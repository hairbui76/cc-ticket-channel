// Passwords on identities (migration 21): validation, the argon2id store, the password marker that
// password sessions and grants are bound to, Auth's markers, and the set-password CLI
// (TEST_DATABASE_URL, see ts/testing.ts).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth, provision } from "./auth";
import { connect, migrate, type Sql } from "./db";
import { issueIdentity, loadIdentities, rotateIdentity } from "./identities";
import { dummyVerifies, passwordMarker, readPasswordHash, setPassword, validatePassword, hashPassword, storePassword, verifyPassword, verifyRolePassword } from "./passwords";
import { brokerEnv, createTestDatabase, dropTestDatabase, root, waitFor } from "./testing";

const dir = mkdtempSync(join(tmpdir(), "ticket-passwords-"));
const keys = join(dir, "keys");
const urlFile = join(dir, "database-url");
let url: string;
let sql: Sql;
let auth: Auth;
const fileToken = (actor: string) => readFileSync(join(keys, `${actor}.token`), "utf8").trim();
const reload = async () => {
  const { rows, revoked } = await loadIdentities(sql);
  auth.applyIdentities(rows, revoked);
};

beforeAll(async () => {
  provision(keys, ["B", "C"], false);
  url = await createTestDatabase("passwords");
  writeFileSync(urlFile, url + "\n");
  sql = connect(url, 2);
  await migrate(sql);
  auth = new Auth(keys);
  await issueIdentity(sql, auth, "owner", "admin", null, "cli");
  await reload();
});
afterAll(async () => {
  await sql?.close();
  if (url) await dropTestDatabase(url);
  rmSync(dir, { recursive: true, force: true });
});

test("migration 21 adds the password columns", async () => {
  const columns = new Set((await sql`SELECT column_name AS c FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'identities'`).map((r: { c: string }) => r.c));
  expect(columns.has("password_hash")).toBe(true);
  expect(columns.has("password_changed_at")).toBe(true);
});

test("validatePassword bounds", () => {
  expect(() => validatePassword("short")).toThrow(/8 to 256/);
  expect(() => validatePassword("a".repeat(7))).toThrow(/8 to 256/);
  expect(validatePassword("a".repeat(8))).toBe("a".repeat(8));
  expect(validatePassword("a".repeat(256))).toBe("a".repeat(256));
  expect(() => validatePassword("a".repeat(257))).toThrow(/8 to 256/);
  expect(validatePassword("😀".repeat(256))).toBe("😀".repeat(256)); // code points, not UTF-16 units
  expect(() => validatePassword("😀".repeat(7))).toThrow(/8 to 256/); // 14 UTF-16 units, 7 characters
  expect(() => validatePassword(12345678901234)).toThrow(/8 to 256/);
  expect(validatePassword("  spaced out  ")).toBe("  spaced out  "); // not trimmed
});

test("setPassword stores argon2id, bumps the marker and ends sessions bound to the old marker", async () => {
  const first = await setPassword(sql, auth, "owner", "correct horse battery", "cli");
  const [row] = await sql`SELECT password_hash FROM identities WHERE id='owner'`;
  expect(row.password_hash.startsWith("$argon2id$")).toBe(true);
  await sql`INSERT INTO dashboard_sessions(session_digest,key_digest,expires_at,actor,role) VALUES ('s1',${first.marker},now()+interval '1 day','owner','admin')`;
  const second = await setPassword(sql, auth, "owner", "another long password", "cli");
  expect(second.marker).not.toBe(first.marker);
  expect((await sql`SELECT count(*)::int n FROM dashboard_sessions WHERE session_digest='s1'`)[0].n).toBe(0);
});

test("setPassword revokes OAuth tokens and unused codes bound to the old marker, writes the event and notifies", async () => {
  const { marker: old } = await setPassword(sql, auth, "owner", "a third long password", "cli");
  await sql`INSERT INTO oauth_tokens(token_digest,kind,family,client_id,actor,key_digest,resource,scope,expires_at)
    VALUES ('t-old','access','f1','c','owner',${old},'r','s',${Date.now() + 60_000}),
           ('t-other','access','f2','c','owner','static-digest','r','s',${Date.now() + 60_000})`;
  await sql`INSERT INTO oauth_codes(code_digest,client_id,redirect_uri,code_challenge,actor,key_digest,resource,scope,family,expires_at)
    VALUES ('c-old','c','u','x','owner',${old},'r','s','f1',${Date.now() + 60_000})`;
  const listener = connect(url, 1);
  const seen: string[] = [];
  try {
    const listen = (listener as unknown as { listen(channel: string, onNotify: (payload: string) => void): Promise<unknown> }).listen;
    await listen.call(listener, "identities_changed", payload => { seen.push(payload); });
    const { marker } = await setPassword(sql, auth, "owner", "yet another password", "owner");
    const [{ changed }] = await sql`SELECT password_changed_at AS changed FROM identities WHERE id='owner'`;
    expect(marker).toBe(passwordMarker("owner", changed));
    const tokens = await sql`SELECT token_digest, revoked FROM oauth_tokens ORDER BY token_digest`;
    expect(tokens.map((r: { token_digest: string; revoked: boolean }) => [r.token_digest, r.revoked]))
      .toEqual([["t-old", true], ["t-other", false]]);
    expect((await sql`SELECT count(*)::int n FROM oauth_codes WHERE code_digest='c-old'`)[0].n).toBe(0);
    const events = await sql`SELECT kind, actor, data FROM events WHERE kind IN ('password_set','password_changed') ORDER BY id`;
    expect(events.at(-1)).toMatchObject({ kind: "password_changed", actor: "owner", data: { id: "owner", by: "owner" } });
    expect(events.at(-2)).toMatchObject({ kind: "password_set", actor: "cli", data: { id: "owner", by: "cli" } });
    for (const secret of ["yet another password", "a third long password", "$argon2"]) expect(JSON.stringify(events)).not.toContain(secret);
    await waitFor(() => seen.length > 0, "the identities_changed notification");
  } finally {
    await listener.close();
  }
});

test("setPassword refuses unknown and revoked IDs (404) and bad passwords (400)", async () => {
  await expect(setPassword(sql, auth, "nobody", "long enough password", "cli")).rejects.toMatchObject({ status: 404 });
  await issueIdentity(sql, auth, "gone", "coordinator", null, "cli");
  await sql`UPDATE identities SET revoked_at = now(), key_digest = NULL WHERE id = 'gone'`;
  await expect(setPassword(sql, auth, "gone", "long enough password", "cli")).rejects.toMatchObject({ status: 404 });
  await expect(setPassword(sql, auth, "owner", "short", "cli")).rejects.toMatchObject({ status: 400 });
});

test("workers get no password; a file coordinator gets a password-only row and keeps its token", async () => {
  await expect(setPassword(sql, auth, "B", "long enough password", "cli")).rejects.toMatchObject({ status: 400 });
  await issueIdentity(sql, auth, "dbworker", "worker", null, "cli");
  await expect(setPassword(sql, auth, "dbworker", "long enough password", "cli")).rejects.toMatchObject({ status: 400 });
  await expect(issueIdentity(sql, auth, "w2", "worker", null, "cli", "long enough password")).rejects.toMatchObject({ status: 400 });
  await setPassword(sql, auth, "A", "long enough password", "cli");
  const [row] = await sql`SELECT role, key_digest FROM identities WHERE id='A'`;
  expect(row).toMatchObject({ role: "coordinator", key_digest: null });
  const { rows, revoked } = await loadIdentities(sql);
  auth.applyIdentities(rows, revoked);            // no clash throw
  expect(auth.staticKey(fileToken("A"))?.actor).toBe("A");
  expect(auth.roleOf("A")).toBe("coordinator");
  expect(auth.passwordMarkerOf("A")).toBeDefined();
  expect(auth.passwordMarkerOf("B")).toBeUndefined();
  expect(auth.credentialLive("A", auth.passwordMarkerOf("A")!)).toBe(true);
  expect(auth.credentialLive("A", auth.staticKey(fileToken("A"))!.keyDigest)).toBe(true);
  expect(auth.credentialLive("B", auth.passwordMarkerOf("A")!)).toBe(false);
  expect(auth.credentialLive("A", "stale")).toBe(false);
  // A second set-password on the same file actor reuses its row.
  await setPassword(sql, auth, "a", "another long password", "cli");
  expect((await sql`SELECT count(*)::int n FROM identities WHERE lower(id)='a'`)[0].n).toBe(1);
});

test("a password-only row written for another --coordinator gives a file worker no marker", async () => {
  // A has a password-only coordinator row (set under the default --coordinator A, test above); a
  // broker run with --coordinator B sees A as a file worker.
  const [row] = await sql`SELECT role, password_hash IS NOT NULL AS has FROM identities WHERE id='A'`;
  expect(row).toMatchObject({ role: "coordinator", has: true });
  const other = new Auth(keys, undefined, "B");
  const { rows, revoked } = await loadIdentities(sql);
  other.applyIdentities(rows, revoked);
  expect(other.roleOf("A")).toBe("worker");
  const marker = auth.passwordMarkerOf("A");
  expect(marker).toBeDefined(); // under the default --coordinator A it has one
  expect(other.passwordMarkerOf("A")).toBeUndefined();
  expect(other.credentialLive("A", marker!)).toBe(false);
  expect(other.staticKey(fileToken("A"))?.actor).toBe("A");
});

test("Auth markers follow password changes and revokes", async () => {
  await reload();
  const before = auth.passwordMarkerOf("owner");
  expect(before).toBeDefined();
  const { marker: set } = await setPassword(sql, auth, "owner", "rotated long password", "cli");
  expect(auth.passwordMarkerOf("owner")).toBe(before!); // until the reload
  await reload();
  expect(auth.passwordMarkerOf("owner")).toBe(set); // the marker setPassword returned is the one Auth loads
  expect(auth.passwordMarkerOf("owner")).not.toBe(before!);
  expect(auth.credentialLive("owner", before!)).toBe(false);
  await issueIdentity(sql, auth, "phuong", "coordinator", null, "cli", "a coordinator password");
  await reload();
  const marker = auth.passwordMarkerOf("phuong");
  expect(marker).toBeDefined();
  await sql`UPDATE identities SET revoked_at = now(), key_digest = NULL WHERE id = 'phuong'`;
  await reload();
  expect(auth.passwordMarkerOf("phuong")).toBeUndefined();
  expect(auth.credentialLive("phuong", marker!)).toBe(false);
});

test("readPasswordHash looks up case-folded and reports role and liveness", async () => {
  const found = await readPasswordHash(sql, "OWNER");
  expect(found.hash?.startsWith("$argon2id$")).toBe(true);
  expect(found).toMatchObject({ role: "admin", live: true });
  expect(await readPasswordHash(sql, "nobody")).toEqual({ hash: null, role: null, live: false });
  expect(await readPasswordHash(sql, "phuong")).toMatchObject({ role: "coordinator", live: false });
  expect(await verifyPassword("rotated long password", found.hash)).toBe(true);
  expect(await verifyPassword("wrong long password!", found.hash)).toBe(false);
});

test("verifyPassword with no hash runs the dummy verify", async () => {
  const before = dummyVerifies();
  expect(await verifyPassword("whatever-long-pw", null)).toBe(false);
  expect(dummyVerifies()).toBe(before + 1);
});

test("CLI set-password --stdin sets the hash and prints nothing containing it", async () => {
  const password = "piped cli password 42";
  const result = Bun.spawnSync(["bun", "ts/broker.ts", "set-password", "owner", "--stdin", "--keys", keys, "--database-url-file", urlFile],
    { cwd: root, env: brokerEnv(), stdin: new TextEncoder().encode(password + "\n"), stdout: "pipe", stderr: "pipe" });
  const output = result.stdout.toString() + result.stderr.toString();
  expect(result.exitCode).toBe(0);
  const [row] = await sql`SELECT password_hash FROM identities WHERE id='owner'`;
  expect(await verifyPassword(password, row.password_hash)).toBe(true);
  expect(output).not.toContain(password);
  expect(output).not.toContain(row.password_hash);
  const refused = Bun.spawnSync(["bun", "ts/broker.ts", "set-password", "B", "--stdin", "--keys", keys, "--database-url-file", urlFile],
    { cwd: root, env: brokerEnv(), stdin: new TextEncoder().encode(password + "\n"), stdout: "pipe", stderr: "pipe" });
  expect(refused.exitCode).not.toBe(0);
  expect(refused.stderr.toString()).toContain("Workers have no password");
});

test("CLI set-password at a terminal exits once the password is set (stdin released)", async () => {
  const password = "typed at a pty 1234";
  const command = ["bun", "ts/broker.ts", "set-password", "owner", "--keys", keys, "--database-url-file", urlFile]
    .map(arg => `'${arg.replaceAll("'", `'\\''`)}'`).join(" ");
  // script(1) gives the broker a pty; its own stdin stays open (no Ctrl-D), as at a real terminal.
  const child = Bun.spawn(["script", "-qec", command, "/dev/null"],
    { cwd: root, env: brokerEnv(), stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  let output = "";
  void (async () => { for await (const chunk of child.stdout) output += new TextDecoder().decode(chunk); })();
  try {
    await waitFor(() => output.includes("New password"), "the first prompt", { timeoutMs: 15000 });
    child.stdin.write(password + "\n");
    await waitFor(() => output.includes("Repeat it"), "the second prompt", { timeoutMs: 15000 });
    child.stdin.write(password + "\n");
    child.stdin.flush();
    await waitFor(() => output.includes("password set for owner"), "the confirmation", { timeoutMs: 15000 });
    const code = await Promise.race([child.exited, new Promise<"hung">(resolve => setTimeout(() => resolve("hung"), 10000))]);
    expect(code).toBe(0);
    const [row] = await sql`SELECT password_hash FROM identities WHERE id='owner'`;
    expect(await verifyPassword(password, row.password_hash)).toBe(true);
  } finally {
    child.stdin.end();
    child.kill();
  }
}, 60000);

test("rotate brings back an identity revoked by an older broker (hash kept) without its old password", async () => {
  const password = "the pre-rollback password";
  await issueIdentity(sql, auth, "revived", "coordinator", null, "cli", password);
  await reload();
  const old = auth.passwordMarkerOf("revived")!;
  await sql`INSERT INTO dashboard_sessions(session_digest,key_digest,expires_at,actor,role)
    VALUES ('s-revived',${old},now()+interval '1 day','revived','coordinator')`;
  await sql`INSERT INTO oauth_tokens(token_digest,kind,family,client_id,actor,key_digest,resource,scope,expires_at)
    VALUES ('t-revived','refresh','f-revived','c','revived',${old},'r','s',${Date.now() + 60_000})`;
  // The previous release's revoke: it knows nothing of the password columns.
  await sql`UPDATE identities SET revoked_at = now(), revoked_by = 'cli', key_digest = NULL WHERE id = 'revived'`;
  await reload();
  await rotateIdentity(sql, auth, "revived", "cli");
  await reload();
  const [row] = await sql`SELECT password_hash, password_changed_at, revoked_at FROM identities WHERE id='revived'`;
  expect(row).toEqual({ password_hash: null, password_changed_at: null, revoked_at: null });
  expect(auth.passwordMarkerOf("revived")).toBeUndefined();
  expect(await verifyRolePassword(sql, auth, "revived", password, "coordinator")).toEqual({ wrong: true });
  expect((await sql`SELECT count(*)::int n FROM dashboard_sessions WHERE session_digest='s-revived'`)[0].n).toBe(0);
  expect((await sql`SELECT revoked FROM oauth_tokens WHERE token_digest='t-revived'`)[0].revoked).toBe(true);
  // A rotate of a live identity still keeps its password.
  await setPassword(sql, auth, "revived", "a fresh coordinator pw", "cli");
  await rotateIdentity(sql, auth, "revived", "cli");
  await reload();
  expect(await verifyRolePassword(sql, auth, "revived", "a fresh coordinator pw", "coordinator")).toMatchObject({ actor: "revived" });
});

test("passwords are NFC: a composed and a decomposed Vietnamese passphrase match, and length counts after NFC", async () => {
  const composed = "Mật khẩu của tôi đây".normalize("NFC");
  const decomposed = composed.normalize("NFD");
  expect(decomposed).not.toBe(composed);
  expect(validatePassword(decomposed)).toBe(composed);
  // 7 code points in NFC, 13 in NFD: too short.
  const short = "ệệệaaaa";
  expect([...short.normalize("NFD")].length).toBeGreaterThanOrEqual(8);
  expect(() => validatePassword(short.normalize("NFD"))).toThrow(/8 to 256/);
  await issueIdentity(sql, auth, "vi", "coordinator", null, "cli", decomposed);
  await reload();
  expect(await verifyRolePassword(sql, auth, "vi", composed, "coordinator")).toMatchObject({ actor: "vi" });
  await setPassword(sql, auth, "vi", composed, "cli");
  await reload();
  expect(await verifyRolePassword(sql, auth, "vi", decomposed, "coordinator")).toMatchObject({ actor: "vi" });
  const { hash } = await readPasswordHash(sql, "vi");
  expect(await verifyPassword(decomposed, hash)).toBe(true);
  expect(await verifyPassword(composed, hash)).toBe(true);
});

test("storePassword with the marker verified at the start refuses (409) when a reset changed it meanwhile", async () => {
  const { marker: verified } = await setPassword(sql, auth, "owner", "the password verified first", "cli");
  // The concurrent reset commits between the verify and the change's write.
  await setPassword(sql, auth, "owner", "the admin's reset password", "cli");
  const hash = await hashPassword("the change that came late");
  await expect(sql.begin(tx => storePassword(tx, auth, "owner", hash, "owner", undefined, verified)))
    .rejects.toMatchObject({ status: 409, message: "Your password was changed meanwhile; sign in again" });
  const { hash: stored } = await readPasswordHash(sql, "owner");
  expect(await verifyPassword("the admin's reset password", stored)).toBe(true);
  // With the current marker the change goes through.
  const [{ changed }] = await sql`SELECT password_changed_at AS changed FROM identities WHERE id='owner'`;
  await sql.begin(tx => storePassword(tx, auth, "owner", hash, "owner", undefined, passwordMarker("owner", changed)));
  expect(await verifyPassword("the change that came late", (await readPasswordHash(sql, "owner")).hash)).toBe(true);
});
