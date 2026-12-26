import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { codexAccount, codexHome } from "./account";
import { codexTokenBilling } from "./codex-usage";

test("account and billing use the explicit Codex home", () => {
  expect(codexHome({})).toBe(join(homedir(), ".codex"));
  const home = mkdtempSync(join(tmpdir(), "codex-home-"));
  try {
    const claims = Buffer.from(JSON.stringify({ email: "second@example.com" })).toString("base64url");
    writeFileSync(join(home, "auth.json"), JSON.stringify({ tokens: { id_token: `h.${claims}.s` } }));
    const env = { CODEX_HOME: home, TICKET_ACCOUNT_FILE: join(home, "missing.account"), OPENAI_API_KEY: "unused" };
    expect(codexAccount("no-such-worker", env)).toBe("second@example.com");
    expect(codexTokenBilling(env)).toBe("subscription");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("the worker refuses an invalid explicit Codex home before starting the App Server", () => {
  const dir = mkdtempSync(join(tmpdir(), "codex-home-invalid-"));
  const unreadable = join(dir, "unreadable");
  try {
    mkdirSync(unreadable, { mode: 0o000 });
    const token = join(dir, "token");
    writeFileSync(token, "fake-token\n");
    const command = join(dir, "fake-codex");
    writeFileSync(command, "#!/bin/sh\nprintf 'launched' > launched\n", { mode: 0o700 });
    const worker = join(import.meta.dir, "codex-worker.ts");
    const cases = [
      ["", "must be an absolute path"],
      ["relative", "must be an absolute path"],
      [join(dir, "missing"), "must name an existing readable and searchable directory"],
      [token, "must name an existing readable and searchable directory"],
    ];
    if (process.getuid?.() !== 0) cases.push([unreadable, "must name an existing readable and searchable directory"]);
    for (const [home, reason] of cases) {
      const result = Bun.spawnSync([process.execPath, worker, "--actor", "B", "--cwd", dir,
        "--token-file", token, "--codex", command, "--no-containment"], {
        cwd: dir, timeout: 2_000, env: { HOME: dir, PATH: process.env.PATH, CODEX_HOME: home },
      });
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toContain(`CODEX_HOME ${reason}`);
      expect(existsSync(join(dir, "launched"))).toBe(false);
    }
  } finally {
    chmodSync(unreadable, 0o700);
    rmSync(dir, { recursive: true, force: true });
  }
});
