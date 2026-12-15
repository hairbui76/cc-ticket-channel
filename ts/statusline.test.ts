// statusline.py (Claude Code status line command): the printed line and the usage.json it writes.
// It is stdlib-only Python, so the system python3 runs it.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const python = process.env.TICKET_STATUSLINE_PYTHON ?? "python3";
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function run(input: string, options: { env?: Record<string, string>; file?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "statusline-"));
  dirs.push(dir);
  const file = options.file ?? join(dir, "state", "usage.json");
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("TICKET_") && name !== "ANTHROPIC_API_KEY"));
  const started = performance.now();
  const result = Bun.spawnSync([python, "statusline.py"], { cwd: root, stdin: Buffer.from(input),
    env: { ...env, HOME: dir, TICKET_USAGE_FILE: file, ...options.env } });
  const elapsed = performance.now() - started;
  return {
    dir, file, elapsed, code: result.exitCode,
    line: result.stdout.toString(), stderr: result.stderr.toString(),
    usage: () => JSON.parse(readFileSync(file, "utf8")),
  };
}

const subscription = {
  session_id: "s1", model: { id: "claude-opus-5-5", display_name: "Opus" },
  cost: { total_cost_usd: 0.84, total_duration_ms: 1000 },
  context_window: { total_input_tokens: 12000, total_output_tokens: 800, context_window_size: 200000 },
  rate_limits: {
    five_hour: { used_percentage: 42.4, resets_at: 1_800_000_000 },
    seven_day: { used_percentage: 18, resets_at: "2027-01-20T10:00:00+02:00" },
  },
  plan: "max",
};

describe("statusline.py", () => {
  test("a subscription prints both windows and writes the usage body atomically with mode 0600", () => {
    const result = run(JSON.stringify(subscription));
    expect(result.code).toBe(0);
    expect(result.line).toBe("5h 42% · 7d 18%\n");
    const usage = result.usage();
    expect(usage).toEqual({
      source: "claude-statusline", plan: "max", observed_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/),
      windows: [
        { id: "five_hour", label: "5 hours", used_percent: 42.4, resets_at: "2027-01-15T08:00:00Z", window_minutes: 300 },
        { id: "seven_day", label: "7 days", used_percent: 18, resets_at: "2027-01-20T08:00:00Z", window_minutes: 10080 },
      ],
      spend: null,
      tokens: { input: 12000, output: 800, total: 12800, period: "session" },
    });
    expect(Math.abs(Date.parse(usage.observed_at) - Date.now())).toBeLessThan(60000);
    expect(statSync(result.file).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(result.dir, "state"))).toEqual(["usage.json"]);
    expect(Buffer.byteLength(readFileSync(result.file))).toBeLessThan(8192);
  });

  test("defaults to ~/.ticket-channel/usage.json and replaces an existing file", () => {
    const first = run(JSON.stringify(subscription), { file: "" });
    const path = join(first.dir, ".ticket-channel", "usage.json");
    expect(JSON.parse(readFileSync(path, "utf8")).windows).toHaveLength(2);
    expect(statSync(join(first.dir, ".ticket-channel")).mode & 0o777).toBe(0o700);
    const file = join(first.dir, "usage.json");
    writeFileSync(file, "old");
    run(JSON.stringify({ ...subscription, rate_limits: { five_hour: { used_percentage: 99 } } }), { file });
    expect(JSON.parse(readFileSync(file, "utf8")).windows).toEqual(
      [{ id: "five_hour", label: "5 hours", used_percent: 99, resets_at: null, window_minutes: 300 }]);
  });

  test("normalises resets_at given in milliseconds, numeric text, ISO with Z, or junk", () => {
    const resets = [1_800_000_000_000, "1800000000", "2027-01-15T08:00:00Z", "soon"];
    const lines = resets.map(value => run(JSON.stringify({ rate_limits: { five_hour: { used_percentage: 1, resets_at: value } } })));
    expect(lines.map(result => result.usage().windows[0].resets_at)).toEqual(
      ["2027-01-15T08:00:00Z", "2027-01-15T08:00:00Z", "2027-01-15T08:00:00Z", null]);
  });

  test("a spend limit becomes spend and is shown next to the windows", () => {
    const result = run(JSON.stringify({ rate_limits: { five_hour: { used_percentage: 5 },
      spend_limit: { used_usd: 12.5, limit_usd: 50, period: "month" } }, cost: { total_cost_usd: 1 } }));
    expect(result.line).toBe("5h 5% · $12.50/$50.00\n");
    expect(result.usage().spend).toEqual({ used_usd: 12.5, limit_usd: 50, period: "month" });
  });

  test("the session cost is spend only with ANTHROPIC_API_KEY; a subscription keeps spend null", () => {
    const input = JSON.stringify({ model: { display_name: "Sonnet" }, cost: { total_cost_usd: 3.4171 },
      context_window: { total_input_tokens: 900 } });
    const plain = run(input);
    expect(plain.line).not.toContain("$");
    expect(plain.line).not.toContain("session");
    expect(plain.usage().spend).toBeNull();
    const result = run(input, { env: { ANTHROPIC_API_KEY: "placeholder-not-a-key" } });
    expect(result.line).toBe("$3.42 session\n");
    expect(result.usage()).toEqual({ source: "claude-statusline", plan: null, observed_at: expect.any(String), windows: [],
      spend: { used_usd: 3.4171, limit_usd: null, period: "session" },
      tokens: { input: 900, output: null, total: 900, period: "session" } });
  });

  test("missing or invalid fields give nulls or are left out", () => {
    const result = run(JSON.stringify({ rate_limits: { five_hour: { used_percentage: 140, resets_at: -5 },
      seven_day: { used_percentage: "high" }, spend_limit: { used_usd: -1, limit_usd: 0 } },
      cost: { total_cost_usd: "free" }, context_window: { total_input_tokens: -3, total_output_tokens: true }, plan: 7 }));
    expect(result.line).toBe("5h 100%\n");
    expect(result.usage()).toEqual({ source: "claude-statusline", plan: null, observed_at: expect.any(String),
      windows: [{ id: "five_hour", label: "5 hours", used_percent: 100, resets_at: null, window_minutes: 300 }],
      spend: null, tokens: null });
  });

  test("input without usage prints the model and writes nothing", () => {
    const result = run(JSON.stringify({ model: { display_name: "Opus" }, rate_limits: null, cost: null }));
    expect(result.line).toBe("Opus\n");
    expect(existsSync(result.file)).toBe(false);
  });

  test("garbage input still prints a line, exits 0 and writes nothing", () => {
    for (const input of ["", "not json", "[1,2]", "null", '{"rate_limits": "x", "cost": [1]}', "\u0000\u00ff"]) {
      const result = run(input);
      expect(result.code).toBe(0);
      expect(result.line).toBe("usage n/a\n");
      expect(existsSync(result.file)).toBe(false);
    }
  });

  test("an unwritable usage file still prints the line", () => {
    const blocker = mkdtempSync(join(tmpdir(), "statusline-block-"));
    dirs.push(blocker);
    writeFileSync(join(blocker, "state"), "a file, not a folder");
    const result = run(JSON.stringify(subscription), { file: join(blocker, "state", "usage.json") });
    expect(result.code).toBe(0);
    expect(result.line).toBe("5h 42% · 7d 18%\n");
  });

  test("finishes quickly", () => {
    run("{}");
    const times = [1, 2, 3].map(() => run(JSON.stringify(subscription)).elapsed);
    // The goal is under 100 ms; the bound leaves room for a loaded test machine.
    expect(Math.min(...times)).toBeLessThan(500);
  });
});
