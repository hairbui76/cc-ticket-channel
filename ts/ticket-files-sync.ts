import { constants, lstatSync, realpathSync, unlinkSync } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rm, writeFile, type FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { runCommand } from "./agy-usage";
import { isObject, RequestError } from "./auth";
import { MAX_FILE_BYTES, MAX_FILES, sniffMime, validateFileName } from "./ticket-files";
import { FILES_IO_POLICY } from "./worker-policy";

export interface BrokerClient {
  request(path: string, options: { signal: AbortSignal; body?: Uint8Array<ArrayBuffer> }): Promise<Response>;
}

type Options = { ticketId: string; root: string; client: BrokerClient; pollMs?: number; toolCopyRoots?: string[] };
type Input = { id: number; name: string };
type Prepared = { inDir: string; outDir: string; inputs: string[] };
const baseName = ".ticket-files";
const ignoreRule = ".ticket-files/";
const requestTimeoutMs = 15_000;
const transferTimeoutMs = 60_000;
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const fileFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

// The worker and the agent share a Linux filesystem. Keep directory handles so a rename or a
// symlink placed by the agent cannot redirect the adapter's reads or pathname-based writes.
const fdPath = (handle: FileHandle) => `/proc/self/fd/${handle.fd}`;
const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code;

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
    const mime = sniffMime(head.subarray(0, offset));
    if (mime !== "image/png" && mime !== "image/jpeg" && mime !== "image/webp") return false;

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

async function cleanToolDirectory(dir: FileHandle, expectedDir: string, sinceMs: number): Promise<number> {
  // Exact path equality checks containment even when a pinned directory is moved mid-walk.
  if (await realpath(fdPath(dir)) !== expectedDir) return 0;
  let count = 0;
  for (const name of await readdir(fdPath(dir))) {
    const path = join(fdPath(dir), name);
    try {
      const stat = await lstat(path);
      if (stat.isDirectory()) {
        const child = await open(path, directoryFlags);
        try { count += await cleanToolDirectory(child, join(expectedDir, name), sinceMs); }
        finally { await child.close(); }
      } else if (stat.isFile() && stat.mtimeMs >= sinceMs && await removeToolImage(path, dir, expectedDir, sinceMs)) {
        count++;
      }
    } catch (error) { if (!vanished(error)) throw error; }
  }
  return count;
}

export async function cleanupToolCopies(roots: string[], sinceMs: number): Promise<number> {
  if (!Number.isFinite(sinceMs)) return 0;
  let count = 0;
  for (const root of roots) {
    const path = resolve(root);
    try {
      const dir = await openToolRoot(path);
      try { count += await cleanToolDirectory(dir, path, sinceMs); }
      finally { await dir.close(); }
    } catch (error) { if (!vanished(error)) throw error; }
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

type Version = { signature: string; size: number };
async function version(file: FileHandle): Promise<Version | undefined> {
  const stat = await file.stat({ bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(MAX_FILE_BYTES)) return;
  return { signature: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`, size: Number(stat.size) };
}

export class TicketFilesSync {
  private readonly endpoint: string;
  private readonly root: string;
  private readonly stopSignal = new AbortController();
  private inputs?: Promise<Input[]>;
  private preparation?: Promise<Prepared>;
  private preparedAt?: number;
  private base?: FileHandle;
  private ticketPath?: string;
  private out?: FileHandle;
  private timer?: ReturnType<typeof setInterval>;
  private scan?: Promise<void>;
  private completion?: Promise<{ uploaded: string[] }>;
  private observed = new Map<string, string>();
  private uploaded = new Map<string, string>();
  private rejected = new Map<string, string>();
  private skipped = new Set<string>();

  constructor(private readonly options: Options) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(options.ticketId)) throw new Error("Invalid ticket ID for file sync");
    this.root = resolve(options.root);
    this.endpoint = `v1/tickets/${encodeURIComponent(options.ticketId)}/files`;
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

  private inputFiles() {
    return this.inputs ??= (async () => {
      const response = await this.request(this.endpoint + "?direction=in", this.stopSignal.signal);
      if (!response.ok) {
        await response.body?.cancel();
        // Earlier brokers have no files endpoint.
        if (response.status === 404) return [];
        throw new RequestError(response.status, `Could not list ticket inputs (HTTP ${response.status})`);
      }
      const data: unknown = await response.json();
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

  /** Leave the old ticket prompt and the checkout untouched when files aren't requested. */
  async prompt(body: string): Promise<string> {
    const files = await this.inputFiles();
    if (!files.length && !/(?:^|\n)FILES: out\r?(?:\n|$)/.test(body)) return body;
    const { inDir, outDir } = await this.prepare();
    return `Read inputs from ${JSON.stringify(inDir)} and write outputs to ${JSON.stringify(outDir)}. ${FILES_IO_POLICY}\n\n${body}`;
  }

  prepare(): Promise<Prepared> {
    return this.preparation ??= this.prepareDirectories(Date.now());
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
    }, this.options.pollMs ?? 1000);
    this.timer.unref();
  }

  /** Stop or timeout: keep broker copies already accepted and discard the remaining local files. */
  stop(): void {
    clearInterval(this.timer);
    this.stopSignal.abort();
  }

  private async scanOutput(final: boolean) {
    if (!this.out || this.stopSignal.signal.aborted) return;
    const signal = AbortSignal.any([this.stopSignal.signal, AbortSignal.timeout(transferTimeoutMs)]);
    const previous = this.observed;
    this.observed = new Map();
    try {
      const out = fdPath(this.out);
      for (const entry of await readdir(out, { withFileTypes: true })) {
        if (signal.aborted) break;
        const { name } = entry;
        if (!this.valid(name, "output") || !entry.isFile()) continue;
        await this.scanFile(out, name, previous.get(name), final, signal).catch(error => {
          if (!signal.aborted && codeOf(error) !== "ENOENT") this.log(`Could not sync ${name}: ${codeOf(error) ?? "request failed"}`);
        });
      }
    } catch (error) { this.log(`Could not list outputs: ${codeOf(error) ?? "filesystem error"}`); }
    if (signal.aborted && !this.stopSignal.signal.aborted) this.log("Timed out syncing ticket outputs");
  }

  private async scanFile(out: string, name: string, previous: string | undefined, final: boolean, signal: AbortSignal) {
    const file = await open(join(out, name), fileFlags);
    let current: Version;
    let bytes: Buffer<ArrayBuffer>;
    try {
      const stat = await version(file);
      if (!stat) return;
      current = stat;
      this.observed.set(name, current.signature);
      if (current.signature === this.uploaded.get(name) || current.signature === this.rejected.get(name)) return;
      if (!final && current.signature !== previous) return;
      bytes = Buffer.alloc(current.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (bytesRead === 0) return;
        offset += bytesRead;
      }
      // Read one bounded snapshot and discard it if the file changed while we read it.
      if ((await version(file))?.signature !== current.signature) return;
    } finally { await file.close(); }

    const response = await this.request(`${this.endpoint}?name=${encodeURIComponent(name)}`, signal, bytes);
    if (response.status === 409) this.stop();
    else if (response.ok) this.uploaded.set(name, current.signature);
    else {
      this.log(`Could not upload ${name} (HTTP ${response.status})`);
      if (response.status === 404) this.stop();
      else if ([400, 415].includes(response.status)) this.rejected.set(name, current.signature);
    }
    await response.body?.cancel();
  }

  finish(): Promise<{ uploaded: string[] }> {
    clearInterval(this.timer);
    return this.completion ??= this.finishOnce().finally(async () => {
      if (this.preparedAt === undefined || !this.options.toolCopyRoots?.length) return;
      await cleanupToolCopies(this.options.toolCopyRoots, this.preparedAt).catch(error =>
        this.log(`Could not clean tool copies: ${codeOf(error) ?? "filesystem error"}`));
    });
  }

  private async finishOnce(): Promise<{ uploaded: string[] }> {
    try {
      await this.preparation?.catch(() => {});
      await this.scan;
      // After a completed turn there may be a final file that never reached its second poll.
      // The final scan still checks that a file has not changed during its read.
      await this.scanOutput(true);
      return { uploaded: [...this.uploaded.keys()] };
    } finally {
      this.stop();
      try {
        try { await this.out?.close(); }
        finally { if (this.ticketPath) await rm(this.ticketPath, { recursive: true, force: true }); }
      } catch (error) { this.log(`Could not clean ticket files: ${codeOf(error) ?? "filesystem error"}`); }
      finally {
        await this.base?.close().catch(error => this.log(`Could not close ticket files directory: ${codeOf(error) ?? "filesystem error"}`));
      }
    }
  }
}
