// Model tiers: defaults, mapping validation, alias resolution, precedence and the coordinator allow-list.
import { describe, expect, test } from "bun:test";
import {
  DEFAULT_TIERS, type ModelsReport, effective, isCoordinatorSettable, parseTierMapping, resolveAlias,
} from "./model-tiers";

const message = (fn: () => unknown): string => {
  try { fn(); return ""; } catch (error) { return (error as Error).message; }
};

describe("parseTierMapping", () => {
  test("a full mapping round-trips; JSON text is accepted", () => {
    expect(parseTierMapping(DEFAULT_TIERS)).toEqual(DEFAULT_TIERS);
    expect(parseTierMapping(JSON.stringify(DEFAULT_TIERS))).toEqual(DEFAULT_TIERS);
  });

  test("a partial mapping keeps the defaults elsewhere and does not alias them", () => {
    const mapping = parseTierMapping({ codex: { L: { model: "gpt-6-sol", effort: "low" } } });
    expect(mapping.codex.L).toEqual({ model: "gpt-6-sol", effort: "low" });
    expect(mapping.codex.S).toEqual(DEFAULT_TIERS.codex.S);
    expect(mapping.claude).toEqual(DEFAULT_TIERS.claude);
    mapping.claude.S.model = "changed";
    expect(DEFAULT_TIERS.claude.S.model).toBe("claude-sonnet-5-5");
  });

  test("Claude may use xhigh and max", () => {
    const mapping = parseTierMapping({ claude: { L: { model: "claude-opus-5-5", effort: "max" }, M: { model: "x", effort: "xhigh" } } });
    expect(mapping.claude.L.effort).toBe("max");
    expect(mapping.claude.M.effort).toBe("xhigh");
  });

  test("refusals", () => {
    expect(message(() => parseTierMapping({ codex: { L: { model: "sol-latest", effort: "xhigh" } } }))).toContain("codex.L.effort");
    expect(message(() => parseTierMapping({ codex: { S: { model: "sol-latest", effort: "max" } } }))).toContain("codex.S.effort");
    expect(message(() => parseTierMapping({ claude: { S: { model: "x", effort: "turbo" } } }))).toContain("claude.S.effort");
    expect(message(() => parseTierMapping({ claude: { XL: { model: "x", effort: "high" } } }))).toContain("unknown tier");
    expect(message(() => parseTierMapping({ gemini: { S: { model: "x", effort: "high" } } }))).toContain("unknown kind");
    // agy: AGY_MODELS only, xhigh only for gemini-4-*, no max.
    expect(message(() => parseTierMapping({ agy: { S: { model: "x", effort: "high" } } }))).toContain("agy.S.model");
    expect(message(() => parseTierMapping({ agy: { L: { model: "claude-opus-5-5", effort: "xhigh" } } }))).toContain("agy.L.effort");
    expect(message(() => parseTierMapping({ agy: { L: { model: "gemini-4-neon", effort: "max" } } }))).toContain("agy.L.effort");
    expect(parseTierMapping({ agy: { L: { model: "gemini-4-carbon", effort: "xhigh" } } }).agy.L).toEqual({ model: "gemini-4-carbon", effort: "xhigh" });
    expect(message(() => parseTierMapping({ claude: { S: { model: "x".repeat(101), effort: "high" } } }))).toContain("claude.S.model");
    expect(message(() => parseTierMapping({ claude: { S: { model: "", effort: "high" } } }))).toContain("claude.S.model");
    expect(message(() => parseTierMapping({ claude: { S: { model: "a\nb", effort: "high" } } }))).toContain("claude.S.model");
    expect(message(() => parseTierMapping({ claude: { S: { model: 5, effort: "high" } } }))).toContain("claude.S.model");
    expect(message(() => parseTierMapping({ claude: { S: { model: "x", effort: "high", extra: 1 } } }))).toContain("claude.S.extra");
    expect(message(() => parseTierMapping({ claude: { S: { model: "x" } } }))).toContain("claude.S.effort");
    expect(message(() => parseTierMapping({ claude: [] }))).toContain("claude must be an object");
    expect(message(() => parseTierMapping({ claude: { S: null } }))).toContain("claude.S must be an object");
    expect(message(() => parseTierMapping([]))).toContain("expected an object");
    expect(message(() => parseTierMapping(null))).toContain("expected an object");
    expect(message(() => parseTierMapping("{"))).toContain("not JSON");
  });

  test("a 100-character model is accepted", () => {
    expect(parseTierMapping({ claude: { S: { model: "é".repeat(100), effort: "low" } } }).claude.S.model).toBe("é".repeat(100));
  });
});

describe("resolveAlias", () => {
  const models = ["gpt-5-sol", "gpt-5.9-sol", "gpt-5.10-sol", "gpt-6-terra", "gpt-5.2-terra", "gpt-7-sol-mini", "other"];

  test("the highest version per family, compared numerically", () => {
    expect(resolveAlias("sol-latest", models)).toBe("gpt-5.10-sol");
    expect(resolveAlias("terra-latest", models)).toBe("gpt-6-terra");
    expect(resolveAlias("sol-latest", ["gpt-5.1-sol", "gpt-5-sol"])).toBe("gpt-5.1-sol");
    expect(resolveAlias("sol-latest", [{ id: "gpt-4-sol" }, { id: "gpt-4.1-sol" }])).toBe("gpt-4.1-sol");
  });

  test("none in the list gives null", () => {
    expect(resolveAlias("sol-latest", [])).toBeNull();
    expect(resolveAlias("sol-latest", ["gpt-6-terra", "gpt-7-sol-mini"])).toBeNull();
  });

  test("other ids pass through", () => {
    expect(resolveAlias("gpt-5-sol", [])).toBe("gpt-5-sol");
    expect(resolveAlias("claude-opus-5-5", models)).toBe("claude-opus-5-5");
    expect(resolveAlias("toString", models)).toBe("toString");
  });
});

describe("effective", () => {
  const report: ModelsReport = { models: [
    { id: "claude-opus-5-5", efforts: ["low", "medium", "high"], default_effort: "medium" },
    { id: "claude-sonnet-5-5", efforts: ["low", "high"], default_effort: "low" },
    { id: "claude-haiku-5-5", efforts: [], default_effort: null },
    { id: "gpt-6-sol", efforts: ["low", "medium", "high"], default_effort: "medium" },
    { id: "gpt-6.1-sol", efforts: ["medium"], default_effort: "medium" },
  ] };

  test.each([
    // [request, model, effort, model source, effort source, source]
    [{}, null, null, "default", "default", "default"],
    [{ tier: "L" }, "claude-opus-5-5", "high", "tier", "tier", "tier"],
    [{ tier: "S" }, "claude-sonnet-5-5", "medium", "tier", "tier", "tier"],
    [{ reqModel: "m", reqEffort: "e", tier: "L" }, "m", "e", "explicit", "explicit", "explicit"],
    [{ reqModel: "m", tier: "L" }, "m", "high", "explicit", "tier", "explicit"],
    [{ reqEffort: "low", tier: "L" }, "claude-opus-5-5", "low", "tier", "explicit", "explicit"],
    [{ reqModel: "m" }, "m", null, "explicit", "default", "explicit"],
    [{ reqEffort: "low" }, null, "low", "default", "explicit", "explicit"],
    [{ reqModel: null, reqEffort: null, tier: null }, null, null, "default", "default", "default"],
  ] as const)("claude without a report: %j", (request, model, effort, modelSource, effortSource, source) => {
    expect(effective(request, "claude", DEFAULT_TIERS)).toEqual({
      model, effort, tier: "tier" in request ? request.tier ?? null : null, source, sources: { model: modelSource, effort: effortSource },
    });
  });

  test("the tier effort applies when the chosen model offers it", () => {
    expect(effective({ tier: "L" }, "claude", DEFAULT_TIERS, report))
      .toMatchObject({ model: "claude-opus-5-5", effort: "high", source: "tier" });
  });

  test("an effort the model does not offer falls back to its default_effort, else null", () => {
    expect(effective({ tier: "S" }, "claude", DEFAULT_TIERS, report)).toEqual({
      model: "claude-sonnet-5-5", effort: "low", tier: "S", source: "tier", sources: { model: "tier", effort: "default" },
    });
    expect(effective({ reqModel: "claude-haiku-5-5", tier: "M" }, "claude", DEFAULT_TIERS, report))
      .toMatchObject({ model: "claude-haiku-5-5", effort: null, sources: { model: "explicit", effort: "default" } });
  });

  test("no tier: the chosen model's default_effort from the report", () => {
    expect(effective({ reqModel: "claude-opus-5-5" }, "claude", DEFAULT_TIERS, report))
      .toMatchObject({ effort: "medium", sources: { model: "explicit", effort: "default" } });
  });

  test("a model the report does not list keeps the tier effort (unchecked)", () => {
    expect(effective({ reqModel: "unlisted", tier: "L" }, "claude", DEFAULT_TIERS, report))
      .toMatchObject({ model: "unlisted", effort: "high", sources: { model: "explicit", effort: "tier" } });
  });

  test("an explicit effort is kept even when the model does not offer it", () => {
    expect(effective({ tier: "S", reqEffort: "max" }, "claude", DEFAULT_TIERS, report))
      .toMatchObject({ model: "claude-sonnet-5-5", effort: "max", source: "explicit" });
  });

  test("codex: the alias resolves with a report, then the effort is checked against that model", () => {
    expect(effective({ tier: "L" }, "codex", DEFAULT_TIERS)).toMatchObject({ model: "sol-latest", effort: "high" });
    expect(effective({ tier: "L" }, "codex", DEFAULT_TIERS, report))
      .toMatchObject({ model: "gpt-6.1-sol", effort: "medium", sources: { model: "tier", effort: "default" } });
    expect(effective({ tier: "M" }, "codex", DEFAULT_TIERS, report))
      .toMatchObject({ model: "gpt-6.1-sol", effort: "medium", sources: { model: "tier", effort: "tier" } });
    expect(effective({ tier: "L" }, "codex", DEFAULT_TIERS, { models: [] }))
      .toMatchObject({ model: "sol-latest", effort: "high", source: "tier" });
  });

  test("a custom mapping is used", () => {
    const mapping = parseTierMapping({ claude: { M: { model: "claude-haiku-5-5", effort: "low" } } });
    expect(effective({ tier: "M" }, "claude", mapping)).toMatchObject({ model: "claude-haiku-5-5", effort: "low" });
  });

  test("unknown kinds give the client's defaults", () => {
    for (const kind of ["gemini", "", "toString"]) {
      expect(effective({ reqModel: "m", reqEffort: "high", tier: "L" }, kind, DEFAULT_TIERS, report)).toEqual({
        model: null, effort: null, tier: "L", source: "default", sources: { model: "default", effort: "default" },
      });
    }
  });

  test("an invalid tier counts as none", () => {
    expect(effective({ tier: "XL" as never }, "claude")).toMatchObject({ model: null, effort: null, tier: null, source: "default" });
  });
});

describe("isCoordinatorSettable", () => {
  test.each([
    ["claude", "claude-sonnet-5-5", "medium", true],
    ["claude", "claude-opus-5-5", "medium", true],
    ["claude", "claude-opus-5-5", "high", true],
    ["codex", "sol-latest", "medium", true],
    ["codex", "sol-latest", "high", true],
    ["claude", "claude-sonnet-5-5", "high", false],
    ["claude", "claude-opus-5-5", "max", false],
    ["claude", "claude-opus-5-5", "xhigh", false],
    ["claude", "claude-haiku-5-5", "medium", false],
    ["claude", "sol-latest", "medium", false],
    ["codex", "sol-latest", "low", false],
    ["codex", "sol-latest", "xhigh", false],
    ["codex", "gpt-6-sol", "medium", false],
    ["codex", "terra-latest", "medium", false],
    ["codex", "claude-opus-5-5", "high", false],
    ["agy", "claude-opus-5-5", "high", false],
    ["agy", "gemini-4-neon", "medium", true],
    ["agy", "gemini-4-neon", "xhigh", false],
    ["agy", "claude-sonnet-5-5", "high", true],
    ["agy", "claude-sonnet-5-5", "medium", false],
    ["claude", "toString", "medium", false],
  ] as const)("%s %s %s → %p", (kind, model, effort, allowed) => {
    expect(isCoordinatorSettable(kind, model, effort)).toBe(allowed);
  });
});
