// Runs quota_probe_test.py (the Fable probe and the watcher's merge, against a fake Anthropic API)
// as part of `bun test`. Set TICKET_PYTHON to a Python with requirements.txt installed to skip uv.
import { expect, test } from "bun:test";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const python = process.env.TICKET_PYTHON
  ? [process.env.TICKET_PYTHON]
  : ["uv", "run", "--quiet", "--no-project", "--with-requirements", "requirements.txt", "python"];

test("quota_probe_test.py passes", () => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("TICKET_")));
  const result = Bun.spawnSync([...python, "-m", "unittest", "-v", "quota_probe_test"], { cwd: root, env });
  const output = result.stderr.toString();
  if (result.exitCode !== 0) console.error(output);
  expect(result.exitCode).toBe(0);
  expect(output).toMatch(/\nOK\n?$/);
}, 120000);
