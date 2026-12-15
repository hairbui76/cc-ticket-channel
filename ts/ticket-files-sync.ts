import { createHash } from "node:crypto";
import { constants, lstatSync, realpathSync, unlinkSync, type BigIntStats } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rm, writeFile, type FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { runCommand } from "./agy-usage";
import { isObject, RequestError } from "./auth";
import { isPreviewImage, MAX_FILE_BYTES, MAX_FILES, sniffMime, validateFileName } from "./ticket-files";
import { FILES_IO_POLICY } from "./worker-policy";

export interface BrokerClient {
  request(path: string, options: { signal: AbortSignal; body?: Uint8Array<ArrayBuffer> }): Promise<Response>;
}

type Options = { ticketId: string; root: string; client: BrokerClient; pollMs?: number; toolCopyRoots?: string[];
  now?: () => number; sleep?: (ms: number, signal: AbortSignal) => Promise<void> };
type Input = { id: number; name: string };
type Prepared = { inDir: string; outDir: string; inputs: string[] };
type Finished = { uploaded: string[]; error?: string };
const baseName = ".ticket-files";
const ignoreRule = ".ticket-files/";
const requestTimeoutMs = 15_000;
const transferTimeoutMs = 60_000;
const unsettled = Symbol("unsettled output");
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const fileFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

// The worker and the agent share a Linux filesystem. Keep directory handles so a rename or a
// symlink placed by the agent cannot redirect the adapter's reads or pathname-based writes.
const fdPath = (handle: FileHandle) => `/proc/self/fd/${handle.fd}`;
const codeOf = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

function transferError(error: unknown): string {
  if (error instanceof RequestError) return `HTTP ${error.status}`;
  if (error instanceof Error && error.name === "TimeoutError") return "transfer timed out";
  if (error instanceof Error && error.name === "AbortError") return "transfer cancelled";
  return codeOf(error) ?? "request failed";
}

// Open every component without following symlinks, including ancestors of the configured root.
async function openToolRoot(path: string): Promise<FileHandle> {
  let dir = await open(sep, directoryFlags);
  try {
    for (const part of path.split(sep).filter(Boolean)) {
      const next = await open(join(fdPath(dir), part), directoryFlags);
      const previous = dir;
      dir = next;
      await previous.close();
    }
    return dir;
  } catch (error) {
    await dir.close();
    throw error;
  }
}

function vanished(error: unknown) {
  return ["ENOENT", "ENOTDIR", "ELOOP"].includes(codeOf(error) ?? "");
}

async function removeToolImage(path: string, dir: FileHandle, expectedDir: string, sinceMs: number): Promise<boolean> {
  const file = await open(path, fileFlags);
  try {
    const before = await file.stat();
    if (!before.isFile() || before.mtimeMs < sinceMs) return false;
    const head = Buffer.alloc(12);
    let offset = 0;
    while (offset < head.length) {
      const { bytesRead } = await file.read(head, offset, head.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (!isPreviewImage(sniffMime(head.subarray(0, offset)))) return false;

    // Keep the final containment and identity checks next to unlink without yielding.
    if (realpathSync(fdPath(dir)) !== expectedDir) return false;
    const current = lstatSync(path);
    if (!current.isFile() || current.dev !== before.dev || current.ino !== before.ino
        || current.ctimeMs !== before.ctimeMs || current.mtimeMs !== before.mtimeMs
        || current.size !== before.size) return false;
    unlinkSync(path);
    return true;
  } finally { await file.close(); }
}

// A tool's image cache can grow without bound; each finish walks at most this much of it.
const TOOL_WALK_ENTRIES = 20_000;
const TOOL_WALK_DEPTH = 16;
type Walk = { entries: number; truncated: boolean };

async function cleanToolDirectory(dir: FileHandle, expectedDir: string, sinceMs: number, walk: Walk,
                                  depth = 0): Promise<number> {
  // Exact path equality checks containment even when a pinned directory is moved mid-walk.
  if (await realpath(fdPath(dir)) !== expectedDir) return 0;
  let count = 0;
  for (const name of await readdir(fdPath(dir))) {
    if (++walk.entries > TOOL_WALK_ENTRIES) {
      walk.truncated = true;
      break;
    }
    const path = join(fdPath(dir), name);
    try {
      const stat = await lstat(path);
      if (stat.isDirectory()) {
        if (depth + 1 > TOOL_WALK_DEPTH) {
          walk.truncated = true;
          continue;
        }
        const child = await open(path, directoryFlags);
        try { count += await cleanToolDirectory(child, join(expectedDir, name), sinceMs, walk, depth + 1); }
        finally { await child.close(); }
      } else if (stat.isFile() && stat.mtimeMs >= sinceMs && await removeToolImage(path, dir, expectedDir, sinceMs)) {
        count++;
      }
    } catch (error) { if (!vanished(error)) throw error; }
  }
  return count;
}

export async function cleanupToolCopies(roots: string[], sinceMs: number,
                                        log: (message: string) => void = () => {}): Promise<number> {
  if (!Number.isFinite(sinceMs)) return 0;
  let count = 0;
  for (const root of roots) {
    const path = resolve(root);
    const walk: Walk = { entries: 0, truncated: false };
    try {
      const dir = await openToolRoot(path);
      try { count += await cleanToolDirectory(dir, path, sinceMs, walk); }
      finally { await dir.close(); }
    } catch (error) { if (!vanished(error)) throw error; }
    if (walk.truncated) log(`Stopped cleaning tool copies in ${path} at the walk limit`);
  }
  return count;
}

async function excludeTicketFiles(root: string) {
  const git = await runCommand(["git", "rev-parse", "--path-format=absolute", "--git-path", "info/exclude"],
    { cwd: root, env: { ...process.env, LC_ALL: "C" }, timeoutMs: 2000, maxBytes: 8192 });
  if (git.code === 128 && git.stderr.includes("not a git repository")) return;
  const exclude = git.stdout.trimEnd();
  if (git.code !== 0 || !isAbsolute(exclude)) throw new Error("Could not find Git's local exclude file");
  const info = dirname(exclude);
  await mkdir(info, { recursive: true });
  const dir = await open(info, directoryFlags);
  try {
    const file = await open(join(fdPath(dir), "exclude"),
      constants.O_RDWR | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o644);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1) throw new Error("Git's local exclude file is not a regular file");
      const contents = await file.readFile("utf8");
      if (!contents.split(/\r?\n/).includes(ignoreRule)) await file.appendFile(`\n${ignoreRule}\n`);
    } finally { await file.close(); }
  } finally { await dir.close(); }
}

async function mkdirIfMissing(path: string) {
  try { await mkdir(path, { mode: 0o700 }); }
  catch (error) { if (codeOf(error) !== "EEXIST") throw error; }
}

type Version = { signature: string; size: number; mtimeMs: number };
function version(stat: BigIntStats): Version | undefined {
  if (!stat.isFile() || stat.nlink !== 1n) return;
  return { signature: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
    size: Number(stat.size), mtimeMs: Number(stat.mtimeNs) / 1_000_000 };
}

export class TicketFilesSync {
  private readonly endpoint: string;
  private readonly root: string;
  private readonly pollMs: number;
  private readonly stopSignal = new AbortController();
  private terminal = false;
  private inputs?: Promise<Input[]>;
  private preparation?: Promise<Prepared>;
  private preparedAt?: number;
  private base?: FileHandle;
  private ticketPath?: string;
  private out?: FileHandle;
  private timer?: ReturnType<typeof setInterval>;
  private scan?: Promise<string | undefined>;
  private completion?: Promise<Finished>;
  private observed = new Map<string, string>();
  private uploaded = new Map<string, { signature: string; hash: string } | undefined>();
  private rejected = new Map<string, string>();
  private skipped = new Set<string>();

  constructor(private readonly options: Options) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(options.ticketId)) throw new Error("Invalid ticket ID for file sync");
    this.root = resolve(options.root);
    this.endpoint = `v1/tickets/${encodeURIComponent(options.ticketId)}/files`;
    this.pollMs = options.pollMs ?? 1000;
  }

  private log(message: string) {
    console.error(`[ticket-files] ${this.options.ticketId}: ${message}`);
  }

  private valid(name: unknown, direction: "input" | "output"): name is string {
    try { validateFileName(name as string); return true; }
    catch {
      const label = typeof name === "string" ? JSON.stringify(name.slice(0, 200)) : "(missing or non-string)";
      const key = direction + ":" + label;
      if (!this.skipped.has(key)) {
        this.log(`Skipped invalid ${direction} file name ${label}`);
        this.skipped.add(key);
      }
      return false;
    }
  }

  private request(path: string, signal: AbortSignal, body?: Uint8Array<ArrayBuffer>) {
    signal.throwIfAborted();
    return this.options.client.request(path, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]), body,
    });
  }

  private wait(ms: number, signal: AbortSignal): Promise<void> {
    return this.options.sleep?.(ms, signal) ?? sleep(ms, undefined, { signal });
  }

  private async retryRequest<T>(path: string, signal: AbortSignal, read: (response: Response) => Promise<T>,
                                body?: Uint8Array<ArrayBuffer>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        const response = await this.request(path, signal, body);
        if (response.status >= 500 || response.status === 408 || response.status === 429) {
          await response.body?.cancel().catch(() => {});
          throw new RequestError(response.status, `HTTP ${response.status}`);
        }
        return await read(response);
      } catch (error) {
        if (attempt === 3 || signal.aborted) throw error;
        await this.wait(100 * attempt, signal);
      }
    }
  }

  private inputFiles() {
    return this.inputs ??= (async () => {
      const signal = AbortSignal.any([this.stopSignal.signal, AbortSignal.timeout(transferTimeoutMs)]);
      const response = await this.retryRequest(this.endpoint + "?direction=in", signal, async response => {
        if (response.ok) return { status: response.status, text: await response.text() };
        await response.body?.cancel().catch(() => {});
        return { status: response.status };
      });
      if (response.text === undefined) throw new RequestError(response.status, `HTTP ${response.status}`);
      const data: unknown = JSON.parse(response.text);
      if (!isObject(data) || !Array.isArray(data.files) || data.files.length > MAX_FILES) {
        throw new Error("Invalid broker input file list");
      }
      const files: Input[] = [];
      for (const entry of data.files as unknown[]) {
        const { id, name } = isObject(entry) ? entry : {};
        if (!this.valid(name, "input")) continue;
        if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) {
          throw new Error("Invalid broker input file ID");
        }
        files.push({ id, name });
      }
      return files;
    })();
  }

  /**
   * Leave the old ticket prompt and the checkout untouched when files aren't requested.
   * filesIn is claim_task's files_in (the ticket's input count); brokers before cs-m0 omit it.
   */
  async prompt(body: string, filesIn?: unknown): Promise<string> {
    const expected = /(?:^|\n)FILES: out\r?(?:\n|$)/.test(body)
      || (typeof filesIn === "number" && filesIn > 0);
    let files: Input[];
    try { files = await this.inputFiles(); }
    catch (error) {
      this.stopSignal.signal.throwIfAborted();
      if (expected) throw new Error(`Could not list ticket inputs: ${transferError(error)}`);
      // Earlier brokers have no files endpoint.
      if (!(error instanceof RequestError && error.status === 404)) {
        this.log(`Could not list ticket inputs (${transferError(error)}); running with the original prompt`);
      }
      return body;
    }
    if (!files.length && !expected) return body;
    const { inDir, outDir } = await this.prepare();
    return `Read inputs from ${JSON.stringify(inDir)} and write outputs to ${JSON.stringify(outDir)}. ${FILES_IO_POLICY}\n\n${body}`;
  }

  prepare(): Promise<Prepared> {
    return this.preparation ??= this.prepareDirectories(this.options.now?.() ?? Date.now());
  }

  private async prepareDirectories(startedAt: number): Promise<Prepared> {
    const files = await this.inputFiles();
    const signal = AbortSignal.any([this.stopSignal.signal, AbortSignal.timeout(transferTimeoutMs)]);
    signal.throwIfAborted();
    if (this.completion) throw new Error("Ticket file sync already finished");
    await excludeTicketFiles(this.root);
    signal.throwIfAborted();
    const root = await open(this.root, directoryFlags);
    try {
      const base = join(fdPath(root), baseName);
      await mkdirIfMissing(base);
      this.base = await open(base, directoryFlags);
    } finally { await root.close(); }
    const ticketPath = join(fdPath(this.base), this.options.ticketId);
    await mkdir(ticketPath, { mode: 0o700 });
    this.ticketPath = ticketPath;
    const dir = await open(ticketPath, directoryFlags);
    try {
      await mkdir(join(fdPath(dir), "in"), { mode: 0o700 });
      await mkdir(join(fdPath(dir), "out"), { mode: 0o700 });
      this.out = await open(join(fdPath(dir), "out"), directoryFlags);
      const input = await open(join(fdPath(dir), "in"), directoryFlags);
      try {
        for (const { id, name } of files) {
          const response = await this.request(`${this.endpoint}/${id}`, signal);
          if (!response.ok) {
            await response.body?.cancel();
            throw new RequestError(response.status, `Could not fetch ticket input ${name} (HTTP ${response.status})`);
          }
          // Inputs are opaque bytes. The broker can serve them all as attachments, regardless of MIME.
          const bytes = await response.arrayBuffer();
          if (bytes.byteLength > MAX_FILE_BYTES) throw new Error(`Ticket input ${name} exceeds 15 MB`);
          await writeFile(join(fdPath(input), name), Buffer.from(bytes), { mode: 0o600, flag: "wx" });
        }
        signal.throwIfAborted();
      } finally { await input.close(); }
    } finally { await dir.close(); }
    const directory = join(this.root, baseName, this.options.ticketId);
    this.preparedAt = startedAt;
    return { inDir: join(directory, "in"), outDir: join(directory, "out"), inputs: files.map(file => file.name) };
  }

  start(): void {
    if (!this.out || this.timer || this.completion || this.stopSignal.signal.aborted) return;
    this.timer = setInterval(() => {
      this.scan ??= this.scanOutput(false).finally(() => { this.scan = undefined; });
      return this.scan;
    }, this.pollMs);
    this.timer.unref();
  }

  /** Stop sends. A mid-turn stop discards scratch; an interrupted final transfer can retain it. */
  stop(): void {
    clearInterval(this.timer);
    this.stopSignal.abort();
  }

  private async outputNames(out: string, failures: string[], verify: boolean): Promise<string[]> {
    const names: string[] = [];
    for (const entry of await readdir(out, { withFileTypes: true })) {
      if (!this.valid(entry.name, "output") || !entry.isFile()) continue;
      if (!verify) {
        names.push(entry.name);
        continue;
      }
      try {
        const current = version(await lstat(join(out, entry.name), { bigint: true }));
        if (current && current.signature !== this.uploaded.get(entry.name)?.signature) names.push(entry.name);
      } catch (error) {
        if (codeOf(error) !== "ENOENT") failures.push(`${entry.name} (${transferError(error)})`);
      }
    }
    return names;
  }

  private async scanOutput(final: boolean): Promise<string | undefined> {
    if (!this.out || this.stopSignal.signal.aborted) return;
    const signal = AbortSignal.any([this.stopSignal.signal, AbortSignal.timeout(transferTimeoutMs)]);
    const out = fdPath(this.out);
    const failures: string[] = [];
    const list = async (verify: boolean) => {
      try { return await this.outputNames(out, failures, verify); }
      catch (error) {
        const reason = `could not list outputs (${transferError(error)})`;
        if (final && !this.terminal) failures.push(reason);
        else if (!this.stopSignal.signal.aborted) this.log(reason);
        return [];
      }
    };
    let names = await list(false);
    // The final decision needs two samples taken after the turn ended. A periodic sample from
    // just before the end could match a file whose writer is still finishing it.
    if (final) this.observed = new Map();
    do {
      const sampledAt = this.options.now?.() ?? Date.now();
      const previous = this.observed;
      this.observed = new Map();
      const pending: string[] = [];
      for (const name of names) {
        if (this.terminal) return;
        if (!final && signal.aborted) break;
        let result: string | typeof unsettled | undefined;
        try {
          signal.throwIfAborted();
          result = await this.scanFile(out, name, previous.get(name), sampledAt, final, signal);
        } catch (error) { result = transferError(signal.reason ?? error); }
        if (this.terminal) return;
        if (result === unsettled) pending.push(name);
        else if (result) {
          if (final) failures.push(`${name} (${result})`);
          else if (!this.stopSignal.signal.aborted) this.log(`Could not upload ${name}: ${result}`);
        }
      }
      if (!final) break;
      if (!pending.length) {
        // Files can appear or be replaced while other outputs are settling or uploading.
        names = failures.length ? [] : await list(true);
        continue;
      }
      try { await this.wait(this.pollMs, signal); }
      catch (error) {
        const reason = transferError(signal.reason ?? error);
        for (const name of pending) failures.push(`${name} (${reason})`);
        break;
      }
      names = pending;
    } while (names.length);
    if (failures.length) {
      return `Could not upload ticket outputs: ${failures.join(", ")}. Files retained in ${baseName}/${this.options.ticketId}.`;
    }
  }

  private async scanFile(out: string, name: string, previous: string | undefined, sampledAt: number,
                         final: boolean, signal: AbortSignal): Promise<string | typeof unsettled | undefined> {
    let file: FileHandle;
    try { file = await open(join(out, name), fileFlags); }
    catch (error) {
      if (codeOf(error) === "ENOENT") return;
      throw error;
    }
    let current: Version;
    let bytes: Buffer<ArrayBuffer>;
    try {
      const stat = version(await file.stat({ bigint: true }));
      if (!stat) return;
      current = stat;
      if (current.size > MAX_FILE_BYTES) return "file exceeds 15 MB";
      // Both matching samples must be old enough. A write just before the first poll
      // can otherwise look stable at the next poll even while its writer is paused.
      if (sampledAt - current.mtimeMs < this.pollMs) return unsettled;
      this.observed.set(name, current.signature);
      if (current.signature !== previous) return unsettled;
      if (!final && (current.signature === this.uploaded.get(name)?.signature
          || current.signature === this.rejected.get(name))) return;
      bytes = Buffer.alloc(current.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (bytesRead === 0) return unsettled;
        offset += bytesRead;
      }
      // Read one bounded snapshot and discard it if the file changed while we read it.
      if (version(await file.stat({ bigint: true }))?.signature !== current.signature) return unsettled;
    } finally { await file.close(); }

    const hash = createHash("sha256").update(bytes).digest("hex");
    if (this.uploaded.get(name)?.hash === hash) {
      this.uploaded.set(name, { signature: current.signature, hash });
      return;
    }
    // If a POST loses its response, the broker may already have replaced these bytes.
    if (this.uploaded.has(name)) this.uploaded.set(name, undefined);
    return this.retryRequest(`${this.endpoint}?name=${encodeURIComponent(name)}`, signal, async response => {
      if (response.status === 409) {
        this.terminal = true;
        this.stop();
      }
      await response.body?.cancel().catch(() => {});
      if (response.status === 409) return;
      if (response.ok) this.uploaded.set(name, { signature: current.signature, hash });
      else {
        if ([400, 415].includes(response.status)) this.rejected.set(name, current.signature);
        return `HTTP ${response.status}`;
      }
    }, bytes);
  }

  finish(): Promise<Finished> {
    clearInterval(this.timer);
    return this.completion ??= this.finishOnce().then(async result => {
      if (result.error || this.preparedAt === undefined || !this.options.toolCopyRoots?.length) return result;
      await cleanupToolCopies(this.options.toolCopyRoots, this.preparedAt, message => this.log(message)).catch(error =>
        this.log(`Could not clean tool copies: ${codeOf(error) ?? "filesystem error"}`));
      return result;
    });
  }

  private async finishOnce(): Promise<Finished> {
    let error: string | undefined;
    let remove = false;
    try {
      await this.preparation?.catch(() => {});
      await this.scan;
      // Give files written just before completion time to settle within the transfer budget.
      error = await this.scanOutput(true);
      remove = error === undefined;
      const uploaded = [...this.uploaded.keys()];
      return error ? { uploaded, error } : { uploaded };
    } finally {
      this.stop();
      try {
        try { await this.out?.close(); }
        finally { if (remove && this.ticketPath) await rm(this.ticketPath, { recursive: true, force: true }); }
      } catch (error) { this.log(`Could not clean ticket files: ${codeOf(error) ?? "filesystem error"}`); }
      finally {
        await this.base?.close().catch(error => this.log(`Could not close ticket files directory: ${codeOf(error) ?? "filesystem error"}`));
      }
    }
  }
}
