import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FakeBroker, Recorded } from "./fake-broker";

export function fakeClaudeSettings(initial: string, reportGate?: Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "ticket-claude-settings-"));
  const path = join(dir, "settings.json");
  writeFileSync(path, initial, { mode: 0o640 });
  const reports: Recorded[] = [];
  const waiters = new Map<number, (report: Recorded) => void>();
  return {
    dir, path,
    env: { TICKET_CLAUDE_SETTINGS: path, TICKET_USAGE_INTERVAL: "0.3" },
    backups: () => readdirSync(dir).filter(name => name.startsWith("settings.json.bak-")).sort(),
    prepare(broker: FakeBroker) {
      broker.server.reload({ routes: { "/v1/model-config": { POST: async request => {
        const report = { tool: "model-config", body: await request.json() as Record<string, unknown>,
          headers: Object.fromEntries(request.headers), at: performance.now() };
        reports.push(report);
        waiters.get(reports.length - 1)?.(report);
        await reportGate;
        return Response.json({ ok: true });
      } } } });
    },
    report(index: number) {
      if (reports[index]) return Promise.resolve(reports[index]);
      return new Promise<Recorded>((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(index);
          reject(new Error(`Timed out waiting for model-config report ${index + 1}`));
        }, 4000);
        waiters.set(index, report => {
          clearTimeout(timer);
          waiters.delete(index);
          resolve(report);
        });
      });
    },
    race(changes: number) {
      // After the staged settings have been fsynced, simulate an atomic write by /model.
      // sitecustomize is loaded by the fixture's Python, so channel.py needs no test hook.
      writeFileSync(join(dir, "sitecustomize.py"), `
import os
import stat
from pathlib import Path

from_fsync = os.fsync
target = Path(os.environ["TICKET_CLAUDE_SETTINGS"])
remaining = ${changes}

def race_fsync(fd):
    global remaining
    from_fsync(fd)
    if remaining and stat.S_ISREG(os.fstat(fd).st_mode):
        staged = Path(os.readlink(f"/proc/self/fd/{fd}"))
        if staged.parent == target.parent and staged != target and '"model": "opus"' in staged.read_text():
            other = target.with_suffix(".external")
            other.write_text('{"model":"sonnet","effortLevel":"medium","external":%d}\\n' % remaining)
            os.replace(other, target)
            remaining -= 1

os.fsync = race_fsync
`);
      return { ...this.env, PYTHONPATH: dir };
    },
  };
}
