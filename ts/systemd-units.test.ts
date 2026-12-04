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
    // The Claude worker also exits 5 when its session sandbox is unavailable (ts/claude-sandbox.ts).
    RestartPreventExitStatus: kind === "claude-worker" ? "3 4 5" : "3 4",
    KillMode: "mixed",
    KillSignal: "SIGTERM",
    TimeoutStopSec: "30",
    NoNewPrivileges: "yes",
    StandardOutput: "journal",
    StandardError: "journal",
  });
  expect(unit.Install).toEqual({ WantedBy: "default.target" });
});
