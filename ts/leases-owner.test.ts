// Repository-scoped leases across owners (Task 5 of the multi-coordinator plan): a lease holds per
// repository (a lease or assignment without a repo conflicts with every repo), and another owner's
// lease always answers the plain 409, with its ticket redacted to the holder's label: the
// follow-up-to-the-holder exemption and a coordinator's force apply to its own leases only.
// Real broker subprocess on a throwaway database (TEST_DATABASE_URL).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { provision } from "./auth";
import { connect, type Sql } from "./db";
import { type Conflict, normalizeRepo, redactConflicts, suggestion } from "./leases";
import { brokerEnv, createTestDatabase, dropTestDatabase, root, startBroker, waitFor } from "./testing";

test("normalizeRepo", () => {
  for (const raw of ["git@github.com:Hairbui76/CC.git", "https://github.com/hairbui76/cc", "github-ssh:hairbui76/cc.git", "hairbui76/cc",
      "ssh://git@github.com:22/hairbui76/cc.git", " https://github.com/hairbui76/cc/ ", "HairBui76/CC.git"])
    expect(normalizeRepo(raw)).toBe("hairbui76/cc");
  expect(normalizeRepo("My-Repo")).toBe("my-repo");
  expect(normalizeRepo(undefined)).toBeNull();
  expect(normalizeRepo(null)).toBeNull();
  for (const bad of ["a b", "", "  ", 7, "x".repeat(201), "o//n", "/o/n", "o/n?", "o/ü"])
    expect(() => normalizeRepo(bad)).toThrow(/Invalid repo/);
});

describe("redaction of a 409 for a coordinator", () => {
  const own: Conflict = { actor: "C", ticket: "c-1", paths: ["src/**"], status: "queued", repo: "o/one", owner: "c2" };
  const other: Conflict = { actor: "B", ticket: "a-1", paths: ["src/**", "docs/**"], status: "running", repo: "o/one", owner: "A" };
  const label = (id: string) => id === "A" ? "Owner A" : id;
  test("other owners' conflicts lose their ticket and show the label and the overlapping globs; own ones are kept", () => {
    expect(redactConflicts([own, other], ["src/a.ts"], "c2", false, label)).toEqual([own,
      { actor: "B", repo: "o/one", paths: ["src/**"], status: "running", owner_label: "Owner A", ticket: null }]);
    // The admin sees everything.
    expect(redactConflicts([own, other], ["src/a.ts"], "c2", true, label)).toEqual([own, other]);
  });
  test("a follow-up is suggested only when the single holder's leases are the caller's own", () => {
    const split = "split the ticket by files, or use a wip branch and a merge ticket";
    expect(suggestion([other], { available: true, queued: 0 }, "c2")).toBe(split);
    expect(suggestion([other], { available: true, queued: 0 }, "A")).toBe("assign to B as a follow-up (it has 0 waiting)");
  });
});

describe("leases between two coordinators", () => {
  const dir = mkdtempSync(join(tmpdir(), "ticket-leases-owner-"));
  const keys = join(dir, "keys");
  const urlFile = join(dir, "database-url");
  let url = "";
  let sql: Sql;
  let broker: Awaited<ReturnType<typeof startBroker>> | undefined;
  let base = "";
  const tokens: Record<string, string> = {};
  const sessions: Record<string, string> = {};

  const toolAs = (actor: string, op: string, args: unknown) => fetch(`${base}/v1/tools/${op}`, {
    method: "POST", body: JSON.stringify(args),
    headers: { authorization: "Bearer " + tokens[actor], "x-ticket-session": sessions[actor] ??= crypto.randomUUID(),
      "content-type": "application/json" },
  });
  // The workers never connect here: force makes them assignable while offline. That force must not
  // let a conflict with another owner's lease through.
  const assignAs = (actor: string, args: Record<string, unknown>) => toolAs(actor, "assign_task", { force: true, ...args });

  beforeAll(async () => {
    provision(keys, ["B", "C"], false);
    for (const actor of ["A", "B", "C"]) tokens[actor] = readFileSync(join(keys, `${actor}.token`), "utf8").trim();
    url = await createTestDatabase("leases_owner");
    sql = connect(url, 2);
    broker = await startBroker(keys, url, dir);
    base = broker.base;
    const issued = Bun.spawnSync(["bun", "ts/broker.ts", "add-coordinator", "c2", "--keys", keys, "--database-url-file", urlFile],
      { cwd: root, env: brokerEnv(), stdout: "pipe", stderr: "pipe" });
    if (issued.exitCode !== 0) throw new Error(`add-coordinator failed: ${issued.stderr.toString()}`);
    tokens.c2 = issued.stdout.toString().trim();
    await waitFor(async () => (await fetch(base + "/v1/me", { headers: { authorization: "Bearer " + tokens.c2 } })).status === 200,
      "the broker to load c2");
  });
  afterAll(async () => {
    await broker?.stop();
    await sql?.close();
    if (url) await dropTestDatabase(url);
    rmSync(dir, { recursive: true, force: true });
  });

  test("different repos do not conflict; a missing repo conflicts with all", async () => {
    expect((await assignAs("A", { id: "a-1", worker: "B", body: "x", paths: ["src/**"], repo: "git@github.com:O/One.git" })).status).toBe(200);
    expect((await sql`SELECT repo FROM ticket_leases WHERE ticket_id='a-1'`)[0].repo).toBe("o/one");
    expect((await assignAs("c2", { id: "c-1", worker: "C", body: "x", paths: ["src/**"], repo: "o/two" })).status).toBe(200);
    expect((await assignAs("c2", { id: "c-2", worker: "C", body: "x", paths: ["src/a.ts"] })).status).toBe(409);
    const bad = await assignAs("c2", { id: "c-x", worker: "C", body: "x", paths: ["lib/**"], repo: "not a repo" });
    expect([bad.status, (await bad.json()).error]).toEqual([400, "Invalid repo"]);
  });

  test("another owner cannot use the holder exemption nor force past the lease", async () => {
    const same = await assignAs("c2", { id: "c-3", worker: "B", body: "x", paths: ["src/x.ts"], repo: "o/one" });
    expect(same.status).toBe(409);
    const forced = await assignAs("c2", { id: "c-4", worker: "C", body: "x", paths: ["src/x.ts"], repo: "o/one", force: true });
    expect(forced.status).toBe(409);
    const body = await forced.json();
    expect(body.conflicts[0]).toMatchObject({ actor: "B", repo: "o/one", ticket: null, owner_label: "A" });
    // Nothing names A's ticket: not the error, the conflicts nor the suggestion.
    expect(JSON.stringify(body)).not.toContain("a-1");
    expect(body.suggestion).toBe("split the ticket by files, or use a wip branch and a merge ticket");
    expect((await sql`SELECT count(*)::int AS n FROM tickets WHERE id IN ('c-3','c-4')`)[0].n).toBe(0);
  });

  test("the owner keeps the follow-up exemption and may force over its own lease", async () => {
    expect((await assignAs("A", { id: "a-2", worker: "B", body: "x", paths: ["src/x.ts"], repo: "o/one" })).status).toBe(200);
    // Forced past its own lease on another worker: allowed and audited.
    expect((await assignAs("A", { id: "a-3", worker: "C", body: "x", paths: ["src/y.ts"], repo: "o/one" })).status).toBe(200);
    const [audit] = await sql`SELECT data FROM events WHERE kind='lease_forced' AND ticket_id='a-3'`;
    expect(audit.data.conflicts.map((c: any) => c.ticket)).toEqual(["a-1"]);
  });

  test("list_workers shows another owner's leases without their ticket", async () => {
    const leasesOf = async (actor: string, worker: string) =>
      (await (await toolAs(actor, "list_workers", {})).json()).workers.find((w: any) => w.id === worker).leases;
    expect(await leasesOf("c2", "B")).toEqual([
      { ticket: null, owner_label: "A", repo: "o/one", paths: ["src/**"], status: "queued" },
      { ticket: null, owner_label: "A", repo: "o/one", paths: ["src/x.ts"], status: "queued" }]);
    expect(await leasesOf("c2", "C")).toEqual([
      { ticket: "c-1", repo: "o/two", paths: ["src/**"], status: "queued" },
      { ticket: null, owner_label: "A", repo: "o/one", paths: ["src/y.ts"], status: "queued" }]);
    expect((await leasesOf("A", "B")).map((l: any) => l.ticket)).toEqual(["a-1", "a-2"]);
  });

  test("reassign: a legacy lease without a repo conflicts with every repo, and force does not pass another owner's", async () => {
    // As a lease written before repos existed.
    await sql`UPDATE ticket_leases SET repo=NULL WHERE ticket_id='c-1'`;
    const moved = await toolAs("c2", "reassign_task", { id: "c-1", worker: "B", force: true });
    expect(moved.status).toBe(409);
    expect((await moved.json()).conflicts.every((c: any) => c.ticket === null && c.owner_label === "A")).toBe(true);
    expect((await sql`SELECT worker FROM tickets WHERE id='c-1'`)[0].worker).toBe("C");
  });
});
