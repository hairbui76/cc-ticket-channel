#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, posix } from "node:path";
import { parseArgs } from "node:util";
import ts from "typescript";
import { shardEnv, shardPython, type Counts } from "./test-sharded";

function git(cwd: string, args: string[], grep = false): string {
  const result = Bun.spawnSync(["git", ...args], { cwd, stderr: "pipe" });
  if (result.exitCode !== 0 && !(grep && result.exitCode === 1)) {
    throw new Error(`git ${args[0]} failed: ${result.stderr.toString().trim()}`);
  }
  return result.stdout.toString();
}

const paths = (output: string) => output.split("\0").filter(Boolean);
const BUN_TEST = /[._](?:test|spec)\.(?:ts|tsx|js|jsx|mts|cts|mjs|cjs)$/;
const PYTEST = /(?:^test_.*|_test)\.py$/;
const isPytest = (file: string) => basename(file) !== "smoke_test.py" && PYTEST.test(basename(file));
const isTsModule = (file: string) => /^(?:ts|scripts)\/.*\.ts$/.test(file);

export function changedPaths(root: string, base: string): string[] {
  const diff = ["diff", "--name-only", "--no-renames", "-z"];
  return [...new Set([
    ...paths(git(root, [...diff, base, "HEAD", "--"])),
    ...paths(git(root, [...diff, "--cached", "--"])),
    ...paths(git(root, [...diff, "--"])),
    ...paths(git(root, ["ls-files", "--others", "--exclude-standard", "-z"])),
  ])].sort();
}

function resolveImport(root: string, test: string, specifier: string, changed: Set<string>): string | undefined {
  if (specifier !== "." && specifier !== ".." && !specifier.startsWith("./") && !specifier.startsWith("../")) return;
  const path = posix.join(posix.dirname(test), specifier);
  const candidates = [path];
  if (/\.[cm]?js$/.test(path)) candidates.push(path.replace(/\.[cm]?js$/, ".ts"));
  else candidates.push(path + ".ts", posix.join(path, "index.ts"));
  // Resolve against existing files as well, so an unchanged file can shadow a candidate.
  const resolved = candidates.find(file => changed.has(file) || statSync(join(root, file), { throwIfNoEntry: false })?.isFile());
  if (resolved && changed.has(resolved)) return resolved;
}

function references(file: string, source: string) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const imports = new Set<string>();
  const strings = new Set<string>();
  const dir = posix.dirname("/" + file);
  const constants = new Map<string, string>();
  // Resolve the repository's join(import.meta.dir, ...) idiom without running test code.
  function staticPath(node: ts.Node): string | undefined {
    if (ts.isPropertyAccessExpression(node) && node.name.text === "dir" &&
        ts.isMetaProperty(node.expression) && node.expression.keywordToken === ts.SyntaxKind.ImportKeyword) return dir;
    if (ts.isIdentifier(node)) return constants.get(node.text);
    if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return;
    const method = node.expression.text;
    if (method !== "join" && method !== "resolve") return;
    const [anchor, ...parts] = node.arguments;
    if (!anchor || !parts.every(ts.isStringLiteralLike)) return;
    const base = staticPath(anchor);
    if (base !== undefined) return posix[method](base, ...parts.map(part => part.text));
  }
  for (const statement of tree.statements) {
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
    for (const { name, initializer } of statement.declarationList.declarations) {
      if (!ts.isIdentifier(name) || !initializer) continue;
      const path = staticPath(initializer);
      if (path !== undefined) constants.set(name.text, path);
    }
  }
  function visit(node: ts.Node) {
    if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) strings.add(node.text);
    let specifier: ts.Node | undefined;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      specifier = node.moduleSpecifier;
    } else if (ts.isExternalModuleReference(node)) {
      specifier = node.expression;
    } else if (ts.isCallExpression(node) && (
      node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === "require")
    )) {
      specifier = node.arguments[0];
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      specifier = node.argument.literal;
    }
    if (specifier) {
      if (ts.isStringLiteralLike(specifier)) imports.add(specifier.text);
      else {
        const path = staticPath(specifier);
        if (path !== undefined) imports.add("./" + posix.relative(dir, path));
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return { imports, strings };
}

function namesPattern(file: string) {
  const name = basename(file).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^\\w.-])${name}(?=$|[^\\w./-])`);
}

export function selectTests(root: string, changed: string[]): { file: string; reason: string }[] {
  const selected = new Map<string, string>();
  for (const file of changed) {
    if ((BUN_TEST.test(file) || isPytest(file)) && existsSync(join(root, file))) selected.set(file, "changed");
  }
  const modules = new Set(changed.filter(isTsModule));
  const named = changed.filter(file => !BUN_TEST.test(file) && !isPytest(file) && !/\.[cm]?tsx?$/.test(file))
    .map(file => ({ file, pattern: namesPattern(file) }));
  if (modules.size || named.length) {
    // Git scopes the search to non-ignored tests in the working tree, including new tests.
    const files = paths(git(root, ["grep", "-l", "-z", "--untracked", "-e", ".", "--",
      ":(glob)**/*[._]test.*", ":(glob)**/*[._]spec.*", ":(glob)**/test_*.py"], true));
    for (const test of new Set(files)) {
      if (selected.has(test)) continue;
      if (BUN_TEST.test(test)) {
        const { imports, strings } = references(test, readFileSync(join(root, test), "utf8"));
        const imported = [...imports].map(specifier => resolveImport(root, test, specifier, modules)).find(Boolean);
        if (imported) selected.set(test, `imports ${imported}`);
        else {
          const match = named.find(({ pattern }) => [...strings].some(value => pattern.test(value)));
          if (match) selected.set(test, `names ${match.file}`);
        }
      } else if (isPytest(test)) {
        const source = readFileSync(join(root, test), "utf8");
        const match = named.find(({ file, pattern }) => {
          if (!file.endsWith(".py")) return false;
          if (dirname(test) === dirname(file) && test === file.slice(0, -3) + "_test.py") return true;
          const module = basename(file, ".py");
          if (!/^\w+$/.test(module)) return false;
          return new RegExp(`^\\s*(?:from|import)\\s+${module}\\b`, "m").test(source)
            || source.split(/["']/).some((part, index) => index % 2 === 1 && pattern.test(part));
        });
        if (match) selected.set(test, `names ${match.file}`);
      }
    }
  }
  return [...selected.keys()].sort().map(file => ({ file, reason: selected.get(file)! }));
}

export function cacheKey(root: string, changed: string[]): string {
  const hash = createHash("sha256");
  // Include the changed set separately, even when a mandatory input is itself changed.
  hash.update(JSON.stringify([...changed].sort()));
  for (const file of [...new Set([...changed, "bun.lock", "package.json", "scripts/check-changed.ts"])].sort()) {
    const path = join(root, file);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    const contents = stat?.isFile() ? readFileSync(path)
      : stat?.isSymbolicLink() ? Buffer.from(readlinkSync(path)) : undefined;
    hash.update(JSON.stringify([file, stat?.isSymbolicLink() ? "symlink" : stat ? "present" : "deleted", contents?.length]));
    if (contents) hash.update(contents);
  }
  return hash.digest("hex");
}

async function run(root: string, args: string[], timeout?: number, env = process.env, reportStdout = true) {
  const child = Bun.spawn(args, { cwd: root, env, stdout: "pipe", stderr: "pipe", timeout, killSignal: "SIGKILL" });
  const signals = ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const;
  let interrupted = false;
  const forward = (signal: NodeJS.Signals) => {
    interrupted = true;
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
  };
  for (const signal of signals) process.on(signal, forward);
  try {
    const [status, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    const code = interrupted ? 130 : status;
    if (code !== 0) {
      if (interrupted) console.error("check:changed: interrupted");
      else if (child.signalCode) console.error(`${args[0]} stopped (${child.signalCode})`);
      if (reportStdout && stdout.trim()) console.error(stdout.trimEnd());
      if (stderr.trim()) console.error(stderr.trimEnd());
    }
    return { stdout, code };
  } finally {
    for (const signal of signals) process.off(signal, forward);
  }
}

async function pytest(root: string, files: string[]) {
  const venv = shardPython(process.env);
  if (!venv.python || venv.error) {
    console.error(venv.error ?? "No test venv Python is available");
    return { code: 1, stdout: "" };
  }
  const scratch = mkdtempSync(join(tmpdir(), "check-changed-pytest-"));
  try {
    // Keep the shared venv immutable. Its Python finds pytest in a per-run overlay.
    const packages = join(scratch, "packages");
    const env = shardEnv(process.env, scratch, "pytest");
    const install = await run(root, ["uv", "pip", "install", "--quiet", "--python", venv.python, "--target", packages, "pytest"], 300_000, env);
    if (install.code !== 0) return install;
    return await run(root, [venv.python, "-m", "pytest", "-q", "--tb=short", "--", ...files.map(file => "./" + file)], 30 * 60_000, {
      ...env, PYTHONPATH: [packages, env.PYTHONPATH].filter(Boolean).join(":"),
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function main() {
  const started = performance.now();
  const { values } = parseArgs({
    options: { base: { type: "string" }, force: { type: "boolean" } },
  });
  const root = git(process.cwd(), ["rev-parse", "--show-toplevel"]).trimEnd();
  const ref = values.base ?? process.env.CHECK_CHANGED_BASE
    ?? git(root, ["for-each-ref", "--sort=-committerdate", "--count=1", "--format=%(refname)", "refs/remotes/*/wip/*-final"]).trim();
  if (!ref) throw new Error("No remote goal-final ref found. Use --base or CHECK_CHANGED_BASE.");
  const commit = git(root, ["rev-parse", "--verify", "--end-of-options", ref + "^{commit}"]).trim();
  const base = git(root, ["merge-base", "HEAD", commit]).trim();
  console.log(`check:changed: base ${base} (${JSON.stringify(ref)})`);
  const changed = changedPaths(root, base);
  const key = changed.length ? cacheKey(root, changed) : undefined;
  const cache = key && join(root, ".cache", "check-changed", key);
  if (cache && !values.force && existsSync(cache)) {
    console.log(`check:changed: cached pass ${key.slice(0, 8)}`);
    return 0;
  }

  const tests = selectTests(root, changed);
  for (const { file, reason } of tests) console.log(`  ${JSON.stringify(file)} (${JSON.stringify(reason).slice(1, -1)})`);
  if (!changed.length) console.log("check:changed: nothing changed, running tsc only");
  else if (!tests.length) console.log("check:changed: no tests selected, running tsc only");
  const tsc = await run(root, [process.execPath, "run", "typecheck"], 300_000);
  const bunFiles = tests.map(test => test.file).filter(file => BUN_TEST.test(file));
  const pyFiles = tests.map(test => test.file).filter(isPytest);
  let bunCode = 0;
  let bunSummary = `${bunFiles.length} Bun files`;
  if (tsc.code !== 130 && bunFiles.length) {
    // The runner owns the shard process groups, timeouts and TEST_FULL_RUN sweep.
    const result = await run(root, [process.execPath, "scripts/test-sharded.ts", "--quiet", "--files", "--", ...bunFiles],
      undefined, process.env, false);
    bunCode = result.code;
    if (result.stdout.length) {
      const counts: Counts = JSON.parse(result.stdout);
      bunSummary += ` (${counts.pass} pass, ${counts.fail} fail, ${counts.skip} skip, ${counts.todo} todo)`;
    }
  }
  const py = pyFiles.length && tsc.code !== 130 && bunCode !== 130 ? await pytest(root, pyFiles) : { code: 0, stdout: "" };
  const pyCounts = py.stdout.match(/\d+ (?:passed|failed|skipped|errors?|xfailed|xpassed)\b/g);
  let failed = tsc.code !== 0 || bunCode !== 0 || py.code !== 0;
  if (!failed && cache) {
    if (cacheKey(root, changedPaths(root, base)) !== key) {
      console.error("check:changed: files changed during verification");
      failed = true;
    } else {
      mkdirSync(dirname(cache), { recursive: true });
      writeFileSync(cache, "");
    }
  }
  const wall = ((performance.now() - started) / 1000).toFixed(1);
  console.log(`check:changed: ${failed ? "failed" : "passed"} | tsc exit ${tsc.code} | ${bunSummary} | ${pyFiles.length} pytest files${pyCounts ? ` (${pyCounts.join(", ")})` : ""} | ${wall}s`);
  return failed ? 1 : 0;
}

if (import.meta.main) {
  try { process.exitCode = await main(); }
  catch (error) {
    console.error(`check:changed: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  }
}
