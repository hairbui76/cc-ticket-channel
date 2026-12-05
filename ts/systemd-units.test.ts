import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

function readUnit(kind: string) {
  const path = join(import.meta.dir, "..", "deploy", "systemd", `ticket-${kind}@.service`);
  const sections: Record<string, Record<string, string>> = {};
  let current: Record<string, string> = {};
  for (const raw of readFileSync(path, "utf8").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      current = sections[line.slice(1, -1)] = {};
      continue;
    }
    const separator = line.indexOf("=");
    expect(separator).toBeGreaterThan(0);
    const key = line.slice(0, separator);
    expect(current).not.toHaveProperty(key);
    current[key] = line.slice(separator + 1);
  }
  return sections;
}

test.each(["codex", "claude-worker", "gemini"])("ticket-%s user service configures the actor and shutdown policy", kind => {
  const unit = readUnit(kind);
  expect(unit.Unit.Description).toContain("%i");
  expect(unit.Service).toMatchObject({
    Environment: expect.stringContaining("TICKET_ACTOR=%i PATH="),
    EnvironmentFile: "%h/.config/ticket-channel/%i.env",
    ExecStart: `%h/.local/bin/ticket-${kind} \${TICKET_CWD}`,
    Type: "exec",
    Restart: "on-failure",
    RestartSec: "10",
    // Every worker exits 5 when its session sandbox (ts/claude-sandbox.ts) or session containment
    // (ts/session-pidns.ts, Codex and agy/Gemini) is unavailable: systemd must not retry it.
    RestartPreventExitStatus: "3 4 5",
    KillMode: "mixed",
    KillSignal: "SIGTERM",
    TimeoutStopSec: "45",
    NoNewPrivileges: "yes",
    StandardOutput: "journal",
    StandardError: "journal",
  });
  expect(unit.Install).toEqual({ WantedBy: "default.target" });
});

test("the Claude unit sets TICKET_CLAUDE_SANDBOX=on itself, so a manager environment cannot turn the sandbox off", () => {
  // systemd: Environment= overrides the manager's environment (environment.d, set-environment);
  // EnvironmentFile= (the actor's env file) overrides Environment=, and stays the operator's switch.
  const service = readUnit("claude-worker").Service;
  expect(service.Environment.split(" ")).toContain("TICKET_CLAUDE_SANDBOX=on");
  expect(service.EnvironmentFile).toBe("%h/.config/ticket-channel/%i.env");
  expect(service.ExecStart).not.toContain("--no-sandbox");
  for (const kind of ["codex", "gemini"]) expect(readUnit(kind).Service.Environment).not.toContain("TICKET_CLAUDE_SANDBOX");
});

test.each(["codex", "gemini"])("the %s unit sets TICKET_SESSION_CONTAINMENT=on itself and never retries exit 5", kind => {
  // As for the Claude sandbox: a manager environment cannot turn containment off; the actor's env file can.
  const service = readUnit(kind).Service;
  expect(service.Environment.split(" ")).toContain("TICKET_SESSION_CONTAINMENT=on");
  expect(service.RestartPreventExitStatus.split(" ")).toContain("5");
  expect(service.EnvironmentFile).toBe("%h/.config/ticket-channel/%i.env");
  expect(service.ExecStart).not.toContain("--no-containment");
  expect(readUnit("claude-worker").Service.Environment).not.toContain("TICKET_SESSION_CONTAINMENT");
});
