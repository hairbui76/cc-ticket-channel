import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, chmod, link, mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { provision, provisionApp } from "./auth";
import { createTestDatabase, dropTestDatabase, provisionAdmin, startBroker, waitFor, TEST_ADMIN_SIGN_IN } from "./testing";
import { cleanupToolCopies, TicketFilesSync, type BrokerClient } from "./ticket-files-sync";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

async function scratch(parent = tmpdir()) {
  const root = await mkdtemp(join(parent, "ticket-files-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("private-copy cleanup deletes only recent images inside real roots", async () => {
  const parent = await scratch();
  const root = join(parent, "images");
  const outside = join(parent, "images-other");
  const nested = join(root, "nested");
  await mkdir(nested, { recursive: true });
  await mkdir(join(outside, "nested"), { recursive: true });
  const png = Buffer.from("89504e470d0a1a0a", "hex");
  const files = {
    png: join(root, "no-extension"),
    jpeg: join(nested, "jpeg-with-wrong-extension.png"),
    webp: join(nested, "webp"),
    old: join(root, "old"),
    state: join(root, "session.png"),
    outside: join(outside, "nested", "outside.png"),
  };
  const since = 2000;
  for (const [path, contents, timestamp] of [
    [files.png, png, since],
    [files.jpeg, Buffer.from("ffd8ff", "hex"), since + 1],
    [files.webp, Buffer.from("RIFF0000WEBP"), since + 1],
    [files.old, png, since - 1],
    [files.state, '{"state":1}', since + 1],
    [files.outside, png, since + 1],
  ] as const) {
    await writeFile(path, contents);
    await utimes(path, timestamp, timestamp);
  }
  const dirLink = join(root, "dir-link");
  const fileLink = join(root, "file-link");
  const rootLink = join(parent, "root-link");
  await symlink(outside, dirLink);
  await symlink(files.outside, fileLink);
  await symlink(outside, rootLink);

  expect(await cleanupToolCopies([root, rootLink, join(rootLink, "nested")], since * 1000)).toBe(3);
  expect(await readdir(nested)).toEqual([]);
  expect((await readdir(root)).sort()).toEqual(["dir-link", "file-link", "nested", "old", "session.png"]);
  expect(await readFile(files.old)).toEqual(png);
  expect(await readFile(files.state, "utf8")).toBe('{"state":1}');
  expect(await readFile(files.outside)).toEqual(png);
});

function fakeBroker(inputs: { id: number; name: string }[] = []) {
  const requests: string[] = [];
  const uploads: { name: string; content: string }[] = [];
  let running = true;
  const client: BrokerClient = { async request(path, { body }) {
    requests.push(path);
    if (path.endsWith("?direction=in")) return Response.json({ files: inputs });
    if (body === undefined) return new Response('{"staged":true}');
    if (!running) return new Response(null, { status: 409 });
    const name = new URL(path, "http://broker/").searchParams.get("name")!;
    uploads.push({ name, content: new TextDecoder().decode(body) });
    return new Response(null, { status: 201 });
  } };
  return { client, requests, uploads, stop: () => { running = false; } };
}

function transferClock(time = Date.now()) {
  return { now: () => time, sleep: async (ms: number) => { time += ms; } };
}

/** Drive the real poll callback with virtual elapsed time, awaiting each scan's filesystem I/O. */
function pollClock() {
  let poll: () => unknown;
  let interval: number;
  let time = 2_000_000;
  let next = 0;
  const nativeInterval = globalThis.setInterval;
  const timer = spyOn(globalThis, "setInterval").mockImplementation(((callback: () => unknown, ms: number) => {
    poll = callback;
    interval = ms;
    next = time + interval;
    return nativeInterval(() => {}, 2_147_483_647);
  }) as typeof setInterval);
  cleanup.push(() => timer.mockRestore());
  return {
    now: () => time,
    sleep: async (ms: number) => { time += ms; },
    async advance(ms: number) {
      const target = time + ms;
      while (next <= target && next > 0) {
        time = next;
        next += interval;
        await poll();
      }
      time = target;
    },
  };
}

test("never publishes the first image chunk and replaces changed bytes at finish", async () => {
  const root = await scratch();
  const broker = fakeBroker();
  const clock = pollClock();
  const sync = new TicketFilesSync({ ticketId: "chunks", root, client: broker.client, now: clock.now, sleep: clock.sleep });
  const { outDir } = await sync.prepare();
  cleanup.push(() => sync.finish());
  sync.start();
  const file = join(outDir, "image.webp");
  await clock.advance(600);
  await writeFile(file, "RIFF0000WEBPfirst-");
  await utimes(file, clock.now() / 1000, clock.now() / 1000);
  await clock.advance(1500);
  expect(broker.uploads).toEqual([]);
  await appendFile(file, "chunk");
  const mtime = clock.now() / 1000;
  await utimes(file, mtime, mtime);
  await clock.advance(1900);
  expect(broker.uploads).toEqual([]);
  await clock.advance(1000);
  expect(broker.uploads).toEqual([{ name: "image.webp", content: "RIFF0000WEBPfirst-chunk" }]);
  await writeFile(file, "RIFF0000WEBPother-chunk");
  await utimes(file, mtime, mtime);
  expect(await sync.finish()).toEqual({ uploaded: ["image.webp"] });
  expect(broker.uploads).toEqual([
    { name: "image.webp", content: "RIFF0000WEBPfirst-chunk" }, { name: "image.webp", content: "RIFF0000WEBPother-chunk" },
  ]);
});

test("finishing between two image chunks waits for the full bytes", async () => {
  const root = await scratch();
  const broker = fakeBroker();
  const clock = transferClock(2_002_000);
  const sync = new TicketFilesSync({
    ticketId: "finishing", root, client: broker.client, now: clock.now,
    sleep: async ms => {
      if (clock.now() === 2_002_000) {
        await appendFile(output, "chunk");
        await utimes(output, 2002.1, 2002.1);
        await writeFile(late, "{}");
        await utimes(late, 2002.1, 2002.1);
      }
      await clock.sleep(ms);
    },
  });
  const { outDir } = await sync.prepare();
  const output = join(outDir, "image.webp");
  const late = join(outDir, "manifest.json");
  await writeFile(output, "RIFF0000WEBPfirst-");
  await utimes(output, 2000.6, 2000.6);
  expect(await sync.finish()).toEqual({ uploaded: ["image.webp", "manifest.json"] });
  expect(broker.uploads).toEqual([
    { name: "image.webp", content: "RIFF0000WEBPfirst-chunk" },
    { name: "manifest.json", content: "{}" },
  ]);
});

test("a terminal 409 preserves earlier uploads and prevents further sends, including at finish", async () => {
  const root = await scratch();
  const broker = fakeBroker();
  const clock = pollClock();
  const sync = new TicketFilesSync({ ticketId: "stopped", root, client: broker.client, now: clock.now });
  const { outDir } = await sync.prepare();
  cleanup.push(() => sync.finish());
  sync.start();
  await writeFile(join(outDir, "accepted.json"), "{}");
  await utimes(join(outDir, "accepted.json"), 2000, 2000);
  await clock.advance(2000);
  broker.stop();
  await Promise.all([writeFile(join(outDir, "later.json"), "{}"), writeFile(join(outDir, "manifest.json"), "{}")]);
  await Promise.all([utimes(join(outDir, "later.json"), 2002, 2002), utimes(join(outDir, "manifest.json"), 2002, 2002)]);
  await clock.advance(4000);
  expect(await sync.finish()).toEqual({ uploaded: ["accepted.json"] });
  expect(broker.requests.filter(path => path.includes("?name="))).toEqual([
    "v1/tickets/stopped/files?name=accepted.json",
    expect.stringMatching(/^v1\/tickets\/stopped\/files\?name=(later|manifest)\.json$/),
  ]);
  expect(broker.uploads).toEqual([{ name: "accepted.json", content: "{}" }]);
  expect(existsSync(join(root, ".ticket-files", "stopped"))).toBe(false);
});

test.each([201, 503])("handles the third final upload response (HTTP %i)", async lastStatus => {
  const root = await scratch();
  const privateRoot = await scratch();
  const image = Buffer.from("ffd8ff", "hex");
  const privateCopy = join(privateRoot, "copy.jpg");
  await writeFile(privateCopy, image);
  await utimes(privateCopy, 2001, 2001);
  const statuses = [503, 503, lastStatus];
  const attempts: Buffer[] = [];
  const sync = new TicketFilesSync({
    ticketId: "retry", root, toolCopyRoots: [privateRoot], ...transferClock(2_000_000),
    client: { async request(_path, { body }) {
      if (!body) return Response.json({ files: [] });
      attempts.push(Buffer.from(body));
      const status = statuses.shift();
      if (!status) throw new Error("Unexpected upload");
      return new Response(null, { status });
    } },
  });
  const { outDir } = await sync.prepare();
  const output = join(outDir, "final.jpg");
  await writeFile(output, image);
  await utimes(output, 2000, 2000);
  const result = await sync.finish();
  expect(attempts).toEqual([image, image, image]);
  if (lastStatus === 201) {
    expect(result).toEqual({ uploaded: ["final.jpg"] });
    expect(existsSync(outDir)).toBe(false);
    expect(existsSync(privateCopy)).toBe(false);
  } else {
    expect(result).toEqual({
      uploaded: [], error: "Could not upload ticket outputs: final.jpg (HTTP 503). Files retained in .ticket-files/retry.",
    });
    expect(await readFile(output)).toEqual(image);
    expect(await readFile(privateCopy)).toEqual(image);
  }
});

test("fails an input list outage when the prompt or claim requires files", async () => {
  const root = await scratch();
  for (const [body, filesIn] of [["FILES: out", undefined], ["A reference is attached", 2]] as const) {
    let attempts = 0;
    const sync = new TicketFilesSync({
      ticketId: "needs-files", root, ...transferClock(),
      client: { async request() {
        attempts++;
        return new Response(null, { status: 503 });
      } },
    });
    await expect(sync.prompt(body, filesIn)).rejects.toThrow("Could not list ticket inputs: HTTP 503");
    expect(attempts).toBe(3);
    expect(existsSync(join(root, ".ticket-files"))).toBe(false);
  }
});

test("skips traversal names and refuses links from the output directory", async () => {
  const root = await scratch();
  const broker = fakeBroker([
    { id: 1, name: "../../escape.json" }, { id: 2, name: ".private.json" },
    { id: 3, name: join(root, "absolute.json") }, { id: 4, name: "reference.json" },
  ]);
  const sync = new TicketFilesSync({ ticketId: "paths", root, client: broker.client, ...transferClock() });
  cleanup.push(() => sync.finish());
  const { inDir, outDir, inputs } = await sync.prepare();
  expect(inputs).toEqual(["reference.json"]);
  expect(await readFile(join(inDir, "reference.json"), "utf8")).toBe('{"staged":true}');
  expect(broker.requests).toEqual(["v1/tickets/paths/files?direction=in", "v1/tickets/paths/files/4"]);
  expect(existsSync(join(root, ".ticket-files", "escape.json"))).toBe(false);
  const outside = join(root, "outside.json");
  await writeFile(outside, '{"outside":true}');
  await symlink(outside, join(outDir, "symlink.json"));
  await link(outside, join(outDir, "hardlink.json"));
  await writeFile(join(outDir, ".hidden.json"), "{}");
  await writeFile(join(outDir, "bad name.json"), "{}");
  await writeFile(join(outDir, "manifest.json"), "{}");
  expect(await sync.finish()).toEqual({ uploaded: ["manifest.json"] });
  expect(broker.uploads).toEqual([{ name: "manifest.json", content: "{}" }]);
  expect(await readFile(outside, "utf8")).toBe('{"outside":true}');
});

test("refuses a symlink in place of the ticket files parent", async () => {
  const root = await scratch();
  const outside = await scratch();
  await symlink(outside, join(root, ".ticket-files"));
  const sync = new TicketFilesSync({ ticketId: "paths", root, client: fakeBroker().client });
  await expect(sync.prepare()).rejects.toThrow();
  await sync.finish();
  expect(existsSync(join(outside, "paths"))).toBe(false);
});

test("the output marker creates ignored scratch space in a Git checkout", async () => {
  const root = await scratch();
  expect(Bun.spawnSync(["git", "init", "-q", root]).exitCode).toBe(0);
  const sync = new TicketFilesSync({ ticketId: "marker", root, client: fakeBroker().client, ...transferClock() });
  cleanup.push(() => sync.finish());
  const plain = "Example: FILES: out";
  expect(await sync.prompt(plain)).toBe(plain);
  expect(existsSync(join(root, ".ticket-files"))).toBe(false);
  const body = "Create a manifest.\r\nFILES: out\r\n";
  expect(await sync.prompt(body)).toContain(JSON.stringify(join(root, ".ticket-files", "marker", "out")));
  const { outDir } = await sync.prepare();
  const name = ".ticket-files/marker/out/manifest.json";
  await writeFile(join(outDir, "manifest.json"), "{}");
  const ignored = Bun.spawnSync(["git", "-C", root, "check-ignore", "-v", name]);
  expect(ignored.exitCode).toBe(0);
  expect(ignored.stdout.toString()).toMatch(/info\/exclude:\d+:\.ticket-files\/\t\.ticket-files\/marker\/out\/manifest\.json/);
});

const project = join(import.meta.dir, "..");
const fixtureRoot = join(project, ".test-sandbox");
const staged = '{"reference":true}';
const manifest = '{"reference":true,"generated":true}';
const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1"/></svg>');
const inputAssets = [
  { name: "reference.pdf", mime: "application/pdf", bytes: Buffer.from(
    "%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n" +
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n" +
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 72 72] >>\nendobj\n" +
    "xref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \n" +
    "trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n184\n%%EOF\n") },
  { name: "reference.svg", mime: "application/octet-stream", bytes: svg },
  // 1x1 RGB PSD with raw channel data, and an empty ZIP archive.
  { name: "reference.psd", mime: "application/octet-stream", bytes: Buffer.from(
    "384250530001000000000000000300000001000000010008000200000000000000000000000000000080ff", "hex") },
  { name: "reference.zip", mime: "application/octet-stream", bytes: Buffer.from(
    "504b0506000000000000000000000000000000000000", "hex") },
];

const codexEngine = { name: "Codex", worker: "codex", fixture: "codex", args: (agent: string, state: string) =>
  ["--codex", agent, "--thread-file", join(state, "thread")] };

const engines = [
  codexEngine,
  { name: "Gemini", worker: "gemini", fixture: "acp", args: (agent: string, state: string) =>
    ["--profile", "gemini", "--gemini", agent, "--state-dir", state, "--session-file", join(state, "session")] },
  { name: "agy", worker: "gemini", fixture: "acp", args: (agent: string, state: string) =>
    ["--profile", "agy", "--gemini", agent, "--state-dir", state, "--session-file", join(state, "session")] },
  { name: "Claude", worker: "claude", fixture: "claude", args: (agent: string, state: string) =>
    ["--claude", agent, "--state-dir", state, "--claude-home", join(state, "agent-home")] },
];

async function fileWritingAgent(dir: string, cwd: string, fixture: string, name: string, ticketId: string) {
  const script = join(dir, "agent.ts");
  const agent = join(dir, name);
  // Add one filesystem operation to the existing protocol fixtures. It runs in the same sandbox
  // as the fixture, immediately before the fake engine replies to the normal ticket prompt.
  await writeFile(script, `
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
const fixture = spawn(process.execPath, [${JSON.stringify(join(import.meta.dir, "testing", `fake-${fixture}.ts`))}, ...process.argv.slice(2)],
  { stdio: ["pipe", "inherit", "inherit"], env: { ...process.env,
    FAKE_CODEX_LOG: ${JSON.stringify(join(cwd, "codex.log"))},
    FAKE_ACP_LOG: ${JSON.stringify(join(cwd, "acp.log"))},
  } });
fixture.once("exit", code => process.exit(code ?? 1));
const cwd = ${JSON.stringify(cwd)};
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  const text = message.params?.input?.[0]?.text ?? message.params?.prompt?.[0]?.text ?? message.message?.content;
  if (typeof text === "string" && text.includes("quick-plain")) {
    writeFileSync(cwd + "/plain-prompt.txt", text);
  }
  if (typeof text === "string" && text.includes("quick-files")) {
    const filesRoot = cwd + "/.ticket-files/" + ${JSON.stringify(ticketId)} + (text.includes("quick-files-failed") ? "-failed" : "");
    if (message.method === "turn/start") {
      if (${JSON.stringify(ticketId)} === "assets") {
        assert.equal(readFileSync(join(process.env.CODEX_HOME, "generated_images", "codex.png")).toString("hex"), "ffd8ff");
      }
      assert.equal(message.params.sandboxPolicy.type, "workspaceWrite");
      assert(message.params.sandboxPolicy.writableRoots.includes(cwd));
    }
    assert(text.includes(filesRoot + "/in"));
    assert(text.includes(filesRoot + "/out"));
    const input = readFileSync(filesRoot + "/in/reference.json", "utf8");
    assert.equal(input, ${JSON.stringify(staged)});
    for (const [name, hex] of ${JSON.stringify(inputAssets.map(({ name, bytes }) => [name, bytes.toString("hex")]))}) {
      assert.equal(readFileSync(filesRoot + "/in/" + name).toString("hex"), hex, name);
    }
    writeFileSync(filesRoot + "/out/final.png", Uint8Array.of(255, 216, 255, 217));
    writeFileSync(filesRoot + "/out/manifest.json",
      JSON.stringify({ ...JSON.parse(input), generated: true }));
  }
  fixture.stdin.write(line + "\\n");
}
fixture.stdin.end();
`);
  await writeFile(agent, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  await chmod(agent, 0o700);
  return agent;
}

async function startFileWorker(engine: typeof engines[number], dir: string, broker: string, token: string, ticketId: string) {
  const cwd = join(dir, "work");
  const home = join(dir, "home");
  const state = join(dir, "state");
  await Promise.all([mkdir(cwd), mkdir(home), mkdir(state)]);
  const codexHome = join(home, ".ticket-channel", "codex-home-B");
  await mkdir(codexHome, { recursive: true });
  // Keep the real adapter and HTTP transport, with virtual time and no retry delays.
  const preload = join(dir, "clock.js");
  await writeFile(preload, `
    import { TicketFilesSync } from ${JSON.stringify(join(import.meta.dir, "ticket-files-sync.ts"))};
    const prompt = TicketFilesSync.prototype.prompt;
    TicketFilesSync.prototype.prompt = function (...args) {
      let time = Date.now();
      this.options.now = () => time;
      this.options.sleep = async ms => { time += ms; };
      return prompt.apply(this, args);
    };
  `);
  expect(Bun.spawnSync(["git", "init", "-q", cwd]).exitCode).toBe(0);
  const agent = await fileWritingAgent(dir, cwd, engine.fixture, engine.name === "agy" ? "agy" : "agent", ticketId);
  const worker = Bun.spawn([process.execPath, "--preload", preload,
    `ts/${engine.worker}-worker.ts`, "--actor", "B", "--cwd", cwd,
    "--broker", broker, "--token-file", token, "--timeout", "15", ...engine.args(agent, state)], {
    cwd: project, stdout: "ignore", stderr: "pipe",
    env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: codexHome, TICKET_FABLE_PROBE_SECONDS: "0" },
  });
  const stderr = new Response(worker.stderr).text();
  cleanup.push(async () => { worker.kill(); await worker.exited; });
  const failure = worker.exited.then(async code => { throw new Error(`Worker exited (${code}): ${await stderr}`); });
  void failure.catch(() => {});
  return { cwd, home, codexHome, failure };
}

type Finish = { status: string; result: string; uploads: { name: string; bytes: string }[]; scratchExists: boolean };

test.each(engines)("$name sends last files before the result and preserves the plain prompt", async engine => {
  await mkdir(fixtureRoot, { recursive: true });
  const dir = await scratch(fixtureRoot);
  const token = join(dir, "token");
  await writeFile(token, "fake-worker-token\n");
  const exerciseOutage = engine.name === "agy";
  const connected = Promise.withResolvers<{ send: (text: string) => unknown }>();
  const ticket = { id: "plain", body: "quick-plain", running: false, finished: Promise.withResolvers<Finish>() };
  const uploads: Finish["uploads"] = [];
  let listAttempts = 0;
  let imageAttempts = 0;
  const broker = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    websocket: { open: socket => { setImmediate(() => connected.resolve(socket)); }, message() {} },
    async fetch(request, server) {
      const url = new URL(request.url);
      if (url.pathname === "/v1/events" && server.upgrade(request)) return;
      if (url.pathname === "/v1/me") return Response.json({ actor: "B", role: "worker", coordinator: "A" });
      if (url.pathname === "/v1/tools/claim_task") {
        const { id } = await request.json();
        if (id !== ticket.id || ticket.running) return Response.json({ claimed_now: false });
        ticket.running = true;
        return Response.json({ claimed_now: true, body: ticket.body });
      }
      if (url.pathname.startsWith("/v1/tickets/") && (request.headers.get("authorization") !== "Bearer fake-worker-token"
          || request.headers.get("x-ticket-actor") !== "B" || !request.headers.has("x-ticket-session"))) {
        return new Response(null, { status: 403 });
      }
      if (url.pathname === "/v1/tickets/plain/files") {
        listAttempts++;
        if (exerciseOutage) return new Response(null, { status: 503 });
        return engine.worker === "codex" ? new Response(null, { status: 404 }) : Response.json({ files: [] });
      }
      if (url.pathname === `/v1/tickets/${ticket.id}/files`) {
        if (request.method === "GET" && url.searchParams.get("direction") === "in") {
          return Response.json({ files: [{ id: 17, name: "reference.json" },
            ...inputAssets.map(({ name, mime }, index) => ({ id: 18 + index, name, mime }))] });
        }
        if (request.method !== "POST") return new Response(null, { status: 405 });
        if (!ticket.running) return new Response(null, { status: 409 });
        const name = url.searchParams.get("name")!;
        const bytes = Buffer.from(await request.arrayBuffer()).toString("hex");
        if (exerciseOutage && name === "final.png") {
          imageAttempts++;
          if (ticket.id === "assets-failed" || imageAttempts <= 2) return new Response(null, { status: 503 });
        }
        uploads.push({ name, bytes });
        return Response.json({ id: 18 }, { status: 201 });
      }
      if (request.method === "GET" && url.pathname === `/v1/tickets/${ticket.id}/files/17`) return new Response(staged);
      const inputPrefix = `/v1/tickets/${ticket.id}/files/`;
      if (request.method === "GET" && url.pathname.startsWith(inputPrefix)) {
        const asset = inputAssets[Number(url.pathname.slice(inputPrefix.length)) - 18];
        if (asset) return new Response(asset.bytes, { headers: { "content-type": "application/octet-stream",
          "content-disposition": `attachment; filename="${asset.name}"`, "x-content-type-options": "nosniff" } });
      }
      if (url.pathname === "/v1/tools/finish_task") {
        const { id, status, result } = await request.json();
        if (id !== ticket.id) return new Response(null, { status: 409 });
        ticket.running = false;
        ticket.finished.resolve({ status, result, uploads: [...uploads], scratchExists: existsSync(join(cwd, ".ticket-files", id)) });
      }
      return Response.json({ ok: true });
    },
  });
  cleanup.push(() => broker.stop(true));
  const { cwd, home, codexHome, failure } = await startFileWorker(engine, dir, broker.url.href, token, "assets");
  const codexCopies = join(codexHome, "generated_images");
  const defaultCopies = join(home, ".codex", "generated_images");
  const defaultCopy = join(defaultCopies, "default.png");
  const agyCopies = join(home, ".gemini", "antigravity-cli", "brain");
  const codexCopy = join(codexCopies, "codex.png");
  const agyCopy = join(agyCopies, "agy.png");
  for (const [directory, copy] of [[codexCopies, codexCopy], [defaultCopies, defaultCopy], [agyCopies, agyCopy]]) {
    await mkdir(directory, { recursive: true });
    await writeFile(copy, Buffer.from("ffd8ff", "hex"));
    // Newer than either ticket's prepare time, without waiting for the filesystem clock.
    await utimes(copy, 4_102_444_800, 4_102_444_800);
  }
  const socket = await Promise.race([connected.promise, failure]);
  const assign = async () => {
    socket.send(JSON.stringify({ kind: "assigned", id: ticket.id, worker: "B", status: "queued" }));
    return Promise.race([ticket.finished.promise, failure]);
  };
  expect(await assign()).toMatchObject({ status: "done", uploads: [], scratchExists: false });
  if (exerciseOutage) expect(listAttempts).toBe(3);
  expect(existsSync(codexCopy)).toBe(true);
  expect(existsSync(agyCopy)).toBe(true);
  expect(existsSync(join(cwd, ".ticket-files"))).toBe(false);
  const plainPrompt = await readFile(join(cwd, "plain-prompt.txt"), "utf8");
  if (engine.worker === "gemini") {
    // Pin the full legacy ACP preamble without copying the shared worker policies into the test (multi-coordinator
    // wave 1 reworded it: "the coordinator that owns this ticket" in the chat line and FILES_POLICY; 0.21.1 added
    // BRANCH_HYGIENE_POLICY after FILES_POLICY).
    expect(createHash("sha256").update(plainPrompt).digest("hex"))
      .toBe("e6b3190257eb79b63ce84d828a0d8c93ee783311bfef166cd59ef1467f71a7a1");
  } else {
    expect(plainPrompt).toBe(engine.worker === "codex" ? "Ticket plain\n\nquick-plain" : "quick-plain");
  }
  ticket.id = "assets";
  ticket.body = "quick-files";
  ticket.finished = Promise.withResolvers<Finish>();
  const result = await assign();
  expect(existsSync(codexCopy)).toBe(engine.name !== "Codex");
  expect(existsSync(defaultCopy)).toBe(true);
  expect(existsSync(agyCopy)).toBe(engine.name !== "agy");
  expect(result).toMatchObject({
    status: "done", scratchExists: false,
  });
  expect(result.uploads.sort((left, right) => left.name.localeCompare(right.name))).toEqual([
    { name: "final.png", bytes: "ffd8ffd9" },
    { name: "manifest.json", bytes: Buffer.from(manifest).toString("hex") },
  ]);
  if (exerciseOutage) {
    expect(imageAttempts).toBe(3);
    imageAttempts = 0;
    uploads.length = 0;
    const privateCopy = Buffer.from("ffd8ff", "hex");
    await writeFile(agyCopy, privateCopy);
    await utimes(agyCopy, 4_102_444_800, 4_102_444_800);
    ticket.id = "assets-failed";
    ticket.body = "quick-files-failed";
    ticket.finished = Promise.withResolvers<Finish>();
    expect(await assign()).toMatchObject({
      status: "failed", result: expect.stringContaining("final.png (HTTP 503)"), scratchExists: true,
      uploads: [{ name: "manifest.json", bytes: Buffer.from(manifest).toString("hex") }],
    });
    expect(imageAttempts).toBe(3);
    expect((await readFile(join(cwd, ".ticket-files", ticket.id, "out", "final.png"))).toString("hex")).toBe("ffd8ffd9");
    expect(await readFile(agyCopy)).toEqual(privateCopy);
  }
}, 20_000);

test("app PDF, SVG, PSD and ZIP inputs reach Codex byte-identical with safe downloads", async () => {
  await mkdir(fixtureRoot, { recursive: true });
  const dir = await scratch(fixtureRoot);
  const keys = join(dir, "keys");
  provision(keys, ["B"], false);
  const app = provisionApp(keys, "studio", ["B"]);
  const url = await createTestDatabase("arbitrary-inputs");
  cleanup.push(() => dropTestDatabase(url));
  await provisionAdmin(url);
  const broker = await startBroker(keys, url, dir);
  cleanup.push(broker.stop);
  const appCall = (path: string, body?: BodyInit) => fetch(broker.base + path, {
    method: body === undefined ? "GET" : "POST", body, headers: { authorization: `Bearer ${app}` },
  });

  const files = new Map<string, number>();
  for (const { name, bytes, mime } of [...inputAssets,
    { name: "reference.json", bytes: Buffer.from(staged), mime: "application/json" }]) {
    const response = await appCall(`/api/files?name=${name}`, bytes);
    expect(response.status).toBe(201);
    const file = await response.json();
    expect(file).toMatchObject({ name, mime, bytes: bytes.length });
    files.set(name, file.id);
  }

  const id = "studio-assets";
  const token = join(keys, "B.token");
  const { failure } = await startFileWorker(codexEngine, dir, broker.base, token, id);
  await Promise.race([failure, waitFor(async () => {
    const response = await appCall("/api/app/workers");
    expect(response.status).toBe(200);
    const workers = await response.json() as { id: string; online: boolean; available: boolean }[];
    return workers.find(worker => worker.id === "B" && worker.online && worker.available);
  }, "Codex to connect")]);

  const assigned = await appCall("/api/tickets", JSON.stringify({
    id, worker: "B", goal: "studio-canvas", body: "quick-files", files: [...files.values()],
  }));
  expect(assigned.status).toBe(200);
  await assigned.body?.cancel();
  const ticket = await Promise.race([failure, waitFor(async () => {
    const response = await appCall(`/api/tickets/${id}`);
    expect(response.status).toBe(200);
    const { ticket } = await response.json();
    return ticket.status === "done" || ticket.status === "failed" ? ticket : undefined;
  }, "Codex to read the input files and finish", { timeoutMs: 10_000 })]);
  expect(ticket).toMatchObject({ status: "done" });

  const svgId = files.get("reference.svg");
  const path = `/api/tickets/${id}/files/${svgId}`;
  const signIn = await fetch(broker.base + "/api/session", {
    method: "POST", headers: { "x-ticket-dashboard": "1" },
    body: JSON.stringify(TEST_ADMIN_SIGN_IN),
  });
  expect(signIn.status).toBe(200);
  const cookie = signIn.headers.get("set-cookie")!.split(";")[0];
  await signIn.body?.cancel();
  for (const response of [
    await appCall(path),
    await fetch(broker.base + path, { headers: { cookie } }),
    await fetch(`${broker.base}/v1/tickets/${id}/files/${svgId}`, {
      headers: { authorization: `Bearer ${(await readFile(token, "utf8")).trim()}` },
    }),
  ]) {
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/octet-stream");
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="reference.svg"');
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(Buffer.from(await response.arrayBuffer())).toEqual(svg);
  }
}, 20_000);
