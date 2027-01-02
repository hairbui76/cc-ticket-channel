// The last line of an agent process's stderr, kept for one purpose: a process that ended without a result says
// why there. It goes into the ticket's failure text, cleaned by cleanMessage.
import type { Readable } from "node:stream";
import { cleanMessage } from "./codex-usage";

/** A longer line loses its end, never its start: half a secret would no longer look like one to cleanMessage. */
const LINE_CHARS = 4096;
const DRAIN_MS = 250;

/** Terminal colours go whole: cleanMessage would only take their escape character. */
const plain = (line: string) => line.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
const saysSomething = (line: string) => /[\p{L}\p{N}]/u.test(plain(line));

export class ErrorTail {
  /** The last finished line that says something, and the line being written. */
  private last = "";
  private current = "";
  private readonly closed: Promise<void>;

  /** Reads stream to its end. forward: also gets every chunk (a process whose stderr goes to the worker's log). */
  constructor(stream: Readable, forward?: (chunk: string) => void) {
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      for (const [index, part] of chunk.split(/[\r\n]/).entries()) {
        if (index) {
          if (saysSomething(this.current)) this.last = this.current;
          this.current = "";
        }
        this.current = (this.current + part).slice(0, LINE_CHARS);
      }
      forward?.(chunk);
    });
    stream.on("error", () => {});
    this.closed = new Promise(resolve => stream.once("close", resolve));
  }

  /** The last line that says something, or undefined. Waits a moment for what the ended process had written. */
  async lastLine(env: Record<string, string | undefined> = process.env): Promise<string | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.closed, new Promise(resolve => { timer = setTimeout(resolve, DRAIN_MS); })]);
    clearTimeout(timer);
    return this.line(env);
  }

  /** The same for what has arrived so far. */
  line(env: Record<string, string | undefined> = process.env): string | undefined {
    const line = saysSomething(this.current) ? this.current : this.last;
    return line ? cleanMessage(plain(line), env) : undefined;
  }
}
