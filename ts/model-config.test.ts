// Model config validation and status rules (pure; the HTTP side is in broker.test.ts).
import { describe, expect, test } from "bun:test";
import { RequestError } from "./auth";
import {
  type ModelConfigReport, checkDesired, modelConfigStatus, parseDesired, parseModelConfigReport, satisfies,
} from "./model-config";

const now = Date.parse("2026-12-04T12:00:00Z");
const valid = () => ({
  current: { model: "opus", effort: "high" },
  models: [
    { id: "opus", label: "Opus", efforts: ["low", "medium", "high"], default_effort: "medium" },
    { id: "sonnet", label: "Sonnet", efforts: ["low", "high"], default_effort: null },
    { id: "flash", label: "Gemini Flash", efforts: [], default_effort: null },
  ],
  applies: "restart", applied_request_id: null, observed_at: "2026-12-04T11:59:00Z",
});

function status(fn: () => unknown): number | string {
  try { fn(); return "ok"; } catch (error) { return error instanceof RequestError ? error.status : String(error); }
}
function message(fn: () => unknown): string {
  try { fn(); return ""; } catch (error) { return (error as Error).message; }
}

describe("parseModelConfigReport", () => {
  test("a valid report, normalized; unknown fields dropped; efforts optional", () => {
    const report = parseModelConfigReport({ ...valid(), extra: 1, models: [...valid().models,
      { id: "pro", label: "Gemini Pro", note: "x" }] }, now);
    expect(report as unknown).toEqual({ ...valid(), observed_at: "2026-12-04T11:59:00.000Z", models: [...valid().models,
      { id: "pro", label: "Gemini Pro", efforts: [], default_effort: null }] });
    expect(parseModelConfigReport({ ...valid(), current: { model: null, effort: null }, models: [], applies: "live",
      applied_request_id: "8d9c3f4e-0000-4000-8000-000000000000" }, now).current).toEqual({ model: null, effort: null });
    // The limits themselves are accepted.
    const many = Array.from({ length: 100 }, (_, i) => ({ id: `m${i}`, label: "é".repeat(100),
      efforts: Array.from({ length: 10 }, (_, j) => `e${j}`), default_effort: "e9" }));
    expect(parseModelConfigReport({ ...valid(), models: many }, now).models.length).toBe(100);
  });

  test("subagents are optional, ordered, and accept up to eight exact entries", () => {
    expect(parseModelConfigReport(valid(), now)).not.toHaveProperty("subagents");
    expect(parseModelConfigReport({ ...valid(), subagents: [] }, now).subagents).toEqual([]);
    const subagents = Array.from({ length: 8 }, (_, index) => ({
      role: `${"é".repeat(39)}${index}`, model: "x".repeat(100), effort: index % 2 ? "e".repeat(100) : null,
    }));
    expect(parseModelConfigReport({ ...valid(), subagents }, now).subagents).toEqual(subagents);
  });

  test("invalid subagent shapes, limits, duplicate roles, and nonprintable text are 400s", () => {
    const validSubagent = { role: "bulk", model: "sonnet", effort: null };
    const cases: [unknown, string][] = [
      [null, "subagents"], [{}, "subagents"], ["bulk", "subagents"],
      [Array.from({ length: 9 }, (_, index) => ({ ...validSubagent, role: String(index) })), "subagents"],
      [[null], "subagents[0]"], [[["bulk", "sonnet", null]], "subagents[0]"],
      [[{ ...validSubagent, extra: true }], "subagents[0]"],
      [[{ ...validSubagent, role: undefined }], "subagents[0].role"],
      [[{ ...validSubagent, role: 3 }], "subagents[0].role"],
      [[{ ...validSubagent, role: "" }], "subagents[0].role"],
      [[{ ...validSubagent, role: "r".repeat(41) }], "subagents[0].role"],
      [[{ ...validSubagent, role: "r\nt" }], "subagents[0].role"],
      [[{ ...validSubagent, role: "r\u202et" }], "subagents[0].role"],
      [[validSubagent, { ...validSubagent, model: "opus" }], "subagents[1].role"],
      [[{ ...validSubagent, model: undefined }], "subagents[0].model"],
      [[{ ...validSubagent, model: null }], "subagents[0].model"],
      [[{ ...validSubagent, model: "" }], "subagents[0].model"],
      [[{ ...validSubagent, model: "m".repeat(101) }], "subagents[0].model"],
      [[{ ...validSubagent, model: "m\u0000" }], "subagents[0].model"],
      [[{ role: "bulk", model: "sonnet" }], "subagents[0].effort"],
      [[{ ...validSubagent, effort: false }], "subagents[0].effort"],
      [[{ ...validSubagent, effort: "" }], "subagents[0].effort"],
      [[{ ...validSubagent, effort: "e".repeat(101) }], "subagents[0].effort"],
      [[{ ...validSubagent, effort: "a\tb" }], "subagents[0].effort"],
    ];
    for (const [subagents, field] of cases) {
      const parse = () => parseModelConfigReport({ ...valid(), subagents }, now);
      expect(status(parse)).toBe(400);
      expect(message(parse)).toEndWith(field);
    }
  });

  test("every invalid field is a 400 that names it", () => {
    const base = valid();
    const model = base.models[0];
    const cases: [unknown, string][] = [
      ["not an object", "Expected a JSON object"],
      [[base], "Expected a JSON object"],
      [{ ...base, current: undefined }, "current"],
      [{ ...base, current: "opus" }, "current"],
      [{ ...base, current: { model: 5, effort: null } }, "current.model"],
      [{ ...base, current: { model: "opus", effort: "" } }, "current.effort"],
      [{ ...base, models: undefined }, "models"],
      [{ ...base, models: {} }, "models"],
      [{ ...base, models: Array.from({ length: 101 }, (_, i) => ({ id: `m${i}`, label: "M" })) }, "models"],
      [{ ...base, models: [model, { ...model, label: "Opus again" }] }, "models"],
      [{ ...base, models: ["opus"] }, "models[0]"],
      [{ ...base, models: [{ ...model, id: "" }] }, "models[0].id"],
      [{ ...base, models: [{ ...model, id: "x".repeat(101) }] }, "models[0].id"],
      [{ ...base, models: [{ ...model, id: "two\nlines" }] }, "models[0].id"],
      [{ ...base, models: [{ ...model, id: "zero​width" }] }, "models[0].id"],
      [{ ...base, models: [{ ...model, label: null }] }, "models[0].label"],
      [{ ...base, models: [{ ...model, efforts: "high" }] }, "models[0].efforts"],
      [{ ...base, models: [{ ...model, efforts: Array.from({ length: 11 }, (_, i) => `e${i}`), default_effort: null }] }, "models[0].efforts"],
      [{ ...base, models: [{ ...model, efforts: ["high", "high"], default_effort: null }] }, "models[0].efforts"],
      [{ ...base, models: [{ ...model, efforts: ["high", 3] }] }, "models[0].efforts[1]"],
      [{ ...base, models: [{ ...model, default_effort: "max" }] }, "models[0].default_effort"],
      [{ ...base, models: [{ ...model, efforts: [], default_effort: "high" }] }, "models[0].default_effort"],
      [{ ...base, applies: "now" }, "applies"],
      [{ ...base, applies: undefined }, "applies"],
      [{ ...base, applied_request_id: "" }, "applied_request_id"],
      [{ ...base, applied_request_id: 7 }, "applied_request_id"],
      [{ ...base, observed_at: "yesterday" }, "observed_at"],
      [{ ...base, observed_at: undefined }, "observed_at"],
      [{ ...base, observed_at: "2026-12-04T12:11:00Z" }, "observed_at"],
    ];
    for (const [body, field] of cases) {
      expect({ body, status: status(() => parseModelConfigReport(body, now)) }).toEqual({ body, status: 400 });
      expect(message(() => parseModelConfigReport(body, now))).toEndWith(field);
    }
  });
});

describe("desired config", () => {
  const report = parseModelConfigReport(valid(), now) as ModelConfigReport;

  test("parseDesired: model and effort, each a string or null; nothing else", () => {
    expect(parseDesired({ model: "opus", effort: "high" })).toEqual({ model: "opus", effort: "high" });
    expect(parseDesired({})).toEqual({ model: null, effort: null });
    expect(parseDesired({ model: null })).toEqual({ model: null, effort: null });
    for (const body of [null, "opus", [], { model: "opus", extra: 1 }, { model: 1 }, { model: "" }, { effort: "x".repeat(101) },
      { effort: "a\tb" }]) {
      expect({ body, status: status(() => parseDesired(body)) }).toEqual({ body, status: 400 });
    }
  });

  test("checkDesired: 409 without a report, 400 for an unknown model or effort", () => {
    expect(status(() => checkDesired({ model: "opus", effort: null }, null))).toBe(409);
    expect(message(() => checkDesired({ model: null, effort: null }, null))).toBe("worker has not reported its models");
    const ok = (model: string | null, effort: string | null) => status(() => checkDesired({ model, effort }, report));
    expect(ok("opus", "high")).toBe("ok");
    expect(ok("sonnet", null)).toBe("ok");
    expect(ok(null, null)).toBe("ok");
    expect(ok("flash", null)).toBe("ok");
    expect(ok("gpt", null)).toBe(400);
    expect(ok("sonnet", "medium")).toBe(400);
    expect(ok("flash", "high")).toBe(400);
    expect(message(() => checkDesired({ model: "flash", effort: "high" }, report))).toBe("model flash has no effort setting");
    expect(message(() => checkDesired({ model: "gpt", effort: null }, report))).toBe("unknown model: gpt");
    // Without a model the effort is checked against the model the client runs now (opus).
    expect(ok(null, "medium")).toBe("ok");
    expect(ok(null, "max")).toBe(400);
    const sonnetNow = { ...report, current: { model: "sonnet", effort: null } };
    expect(status(() => checkDesired({ model: null, effort: "medium" }, sonnetNow))).toBe(400);
    // A current model outside the list (or none): any reported effort.
    const custom = { ...report, current: { model: "custom", effort: null } };
    expect(status(() => checkDesired({ model: null, effort: "medium" }, custom))).toBe("ok");
    expect(status(() => checkDesired({ model: null, effort: "max" }, custom))).toBe(400);
  });

  test("satisfies: every non-null desired field equals the current one", () => {
    expect(satisfies({ model: "opus", effort: "high" }, { model: "opus", effort: "high" })).toBe(true);
    expect(satisfies({ model: "opus", effort: "low" }, { model: "opus", effort: null })).toBe(true);
    expect(satisfies({ model: "sonnet", effort: "high" }, { model: null, effort: "high" })).toBe(true);
    expect(satisfies({ model: "opus", effort: "low" }, { model: "opus", effort: "high" })).toBe(false);
    expect(satisfies({ model: null, effort: null }, { model: "opus", effort: null })).toBe(false);
  });

  test("status: offline, unsupported, in_sync, restart and pending", () => {
    const restart = report;
    const nextTurn = { ...report, applies: "next_turn" as const };
    const desired: { model: string | null; effort: string | null } = { model: "opus", effort: "high" };
    const s = (online: boolean, capable: boolean, d: typeof desired | null, r: ModelConfigReport | null) =>
      modelConfigStatus({ online, capable, desired: d, report: r });
    expect(s(false, true, desired, nextTurn)).toBe("offline");
    expect(s(false, false, null, null)).toBe("offline");
    expect(s(true, false, desired, nextTurn)).toBe("unsupported");
    expect(s(true, false, null, null)).toBe("unsupported");
    expect(s(true, true, null, null)).toBe("in_sync");
    expect(s(true, true, null, nextTurn)).toBe("in_sync");
    expect(s(true, true, desired, nextTurn)).toBe("in_sync");
    expect(s(true, true, desired, restart)).toBe("restart");
    expect(s(true, true, { model: "sonnet", effort: null }, nextTurn)).toBe("pending");
    expect(s(true, true, { model: "sonnet", effort: null }, restart)).toBe("pending");
    expect(s(true, true, desired, null)).toBe("pending");
  });
});
