// The agy side commands: the usage and model-list parsers, the family flags, the safe runner and redaction.
import { describe, expect, test } from "bun:test";
import { familyOf, parseAgyUsage, parseModelList, readAgentUsage, redactLine, runCommand, withLimiting } from "./agy-usage";

const REAL = [
  "Gemini Models\tWeekly Limit Remaining\t100%\t2026-12-11T10:11:02Z",
  "Gemini Models\tFive Hour Limit Remaining\t100%\t2026-12-04T15:11:02Z",
  "Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z",
  "Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z",
].join("\n");
const bun = process.execPath;

describe("parseAgyUsage", () => {
  test("the four real rows of agy 1.5.24: used 0, epoch resets are null", () => {
    expect(parseAgyUsage(REAL)).toEqual([
      { id: "gemini_weekly", family: "gemini", label: "Gemini · weekly", used_percent: 0, resets_at: "2026-12-11T10:11:02Z", window_minutes: 10080 },
      { id: "gemini_five_hour", family: "gemini", label: "Gemini · 5 hours", used_percent: 0, resets_at: "2026-12-04T15:11:02Z", window_minutes: 300 },
      { id: "other_weekly", family: "other", label: "Claude/GPT · weekly", used_percent: 0, resets_at: null, window_minutes: 10080 },
      { id: "other_five_hour", family: "other", label: "Claude/GPT · 5 hours", used_percent: 0, resets_at: null, window_minutes: 300 },
    ]);
  });

  test("remaining 7% is used 93; CRLF, extra columns, case, junk and odd values", () => {
    const text = "header line without tabs\r\n"
      + "GEMINI MODELS\tfive hour limit remaining\t7%\t2026-12-04T15:11:02Z\textra\tcolumns\r\n"
      + "Gemini Models\tWeekly Limit Remaining\t150%\tnot-a-date\r\n"
      + "Claude and GPT models\tDaily Limit Remaining\t50%\t2026-12-04T15:11:02Z\r\n"
      + "Claude and GPT models\tWeekly Limit Remaining\tn/a\t2026-12-04T15:11:02Z\r\n"
      + "<html>\tjunk\t\t\r\n"
      + "Claude and GPT models\tFive Hour Limit Remaining\t-5%\t2026-12-04T15:11:02+02:00\r\n";
    expect(parseAgyUsage(text)).toEqual([
      { id: "gemini_five_hour", family: "gemini", label: "Gemini · 5 hours", used_percent: 93, resets_at: "2026-12-04T15:11:02Z", window_minutes: 300 },
      { id: "gemini_weekly", family: "gemini", label: "Gemini · weekly", used_percent: 0, resets_at: null, window_minutes: 10080 },
      { id: "other_five_hour", family: "other", label: "Claude/GPT · 5 hours", used_percent: 100, resets_at: "2026-12-04T13:11:02Z", window_minutes: 300 },
    ]);
    expect(parseAgyUsage("")).toEqual([]);
    expect(parseAgyUsage("total garbage\nno tabs at all")).toEqual([]);
  });

  test("families and the limiting flags", () => {
    expect(familyOf("gemini-3-pro")).toBe("gemini");
    expect(familyOf("model-x", "Gemini Flash")).toBe("gemini");
    expect(familyOf("claude-sonnet-4-5")).toBe("other");
    expect(familyOf("gpt-5")).toBe("other");
    expect(familyOf(null)).toBe("gemini");
    const windows = parseAgyUsage(REAL);
    expect(withLimiting(windows, "gemini").map(w => [w.id, w.limiting])).toEqual(
      [["gemini_weekly", true], ["gemini_five_hour", true], ["other_weekly", false], ["other_five_hour", false]]);
    expect(withLimiting(windows, "other").every(w => w.limiting === w.id.startsWith("other"))).toBe(true);
    expect(Object.keys(withLimiting(windows, "gemini")[0])).not.toContain("family");
  });
});

describe("parseModelList", () => {
  test("tab or space separated, markers, headers, junk", () => {
    expect(parseModelList("Available models:\n* gemini-3-pro\tGemini 3 Pro\n  claude-sonnet-4-5  Claude Sonnet 4.5\n- gpt-5 - GPT-5 (default)\n\n<html>\nnot a model line here\n"))
      .toEqual({ models: [{ id: "gemini-3-pro", label: "Gemini 3 Pro" }, { id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5" },
        { id: "gpt-5", label: "GPT-5" }, { id: "not", label: "a model line here" }], current: "gemini-3-pro" });
    expect(parseModelList("gemini-2.5-pro\ngemini-2.5-pro\r\nclaude (current)\n").models.map(m => m.id)).toEqual(["gemini-2.5-pro", "claude"]);
    expect(parseModelList("claude (current)\n").current).toBe("claude");
    expect(parseModelList("")).toEqual({ models: [], current: null });
  });
});

describe("the safe runner", () => {
  test("no shell: arguments are passed as they are", async () => {
    const result = await runCommand([bun, "-e", "console.log(JSON.stringify(process.argv.slice(1)))", "$HOME;echo", "a b"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(["$HOME;echo", "a b"]);
  });

  test("a timeout, a nonzero exit, huge output and a missing program", async () => {
    const slow = await runCommand([bun, "-e", "await Bun.sleep(5000)"], { timeoutMs: 200 });
    expect(slow.timedOut).toBe(true);
    const failing = await runCommand([bun, "-e", "console.error('nope'); process.exit(3)"]);
    expect([failing.code, failing.stderr.trim()]).toEqual([3, "nope"]);
    const huge = await runCommand([bun, "-e", "process.stdout.write('x'.repeat(5_000_000))"], { maxBytes: 1000 });
    expect(huge.truncated).toBe(true);
    expect(huge.stdout.length).toBeLessThanOrEqual(1000);
    const missing = await runCommand(["/nonexistent/agy", "usage"]);
    expect(missing.error).toBeString();
  });

  test("readAgentUsage: windows, or [] with one redacted warning line", async () => {
    const print = (text: string, code = 0) => [bun, "-e", `process.stdout.write(${JSON.stringify(text)}); process.exit(${code})`];
    expect((await readAgentUsage(print(REAL))).windows).toHaveLength(4);
    expect(await readAgentUsage(print("junk only\n"))).toEqual({ windows: [], warning: expect.stringContaining("no usage rows") });
    const signedOut = await readAgentUsage(print("Error: not logged in as owner@example.com, token ya29.abcdefghijklmnop\n", 1));
    expect(signedOut.windows).toEqual([]);
    expect(signedOut.warning).toContain("not signed in");
    expect(signedOut.warning).not.toContain("owner@example.com");
    expect(signedOut.warning).not.toContain("ya29.abcdefghijklmnop");
    expect((await readAgentUsage(print("boom", 2))).warning).toContain("exited 2");
    expect((await readAgentUsage([bun, "-e", "await Bun.sleep(5000)"], { timeoutMs: 200 })).warning).toContain("timed out");
    expect((await readAgentUsage([bun, "-e", "process.stdout.write('x'.repeat(200000))"], { maxBytes: 1000 })).warning).toContain("more than expected");
  });

  test("redactLine: emails, Bearer, tokens, control characters, 200 characters", () => {
    const line = redactLine("user a.b+c@example.co.uk Bearer abc.def eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig\nnext " + "y".repeat(300));
    expect(line).toStartWith("user [email] Bearer [redacted] [redacted] next");
    expect(line.length).toBeLessThanOrEqual(200);
  });
});
