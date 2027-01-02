// The end of an agent process's stderr, kept for one purpose: a process that ended without a result says
// why there. Only the last line goes into the ticket's failure text, cleaned by cleanMessage.
import type { Readable } from "node:stream";
import { cleanMessage } from "./codex-usage";

const TAIL_CHARS = 4096;
const DRAIN_MS = 250;

export class ErrorTail {
  private text = "";
  private readonly closed: Promise<void>;

  /** Reads stream to its end. forward: also gets every chunk (a process whose stderr goes to the worker's log). */
  constructor(stream: Readable, forward?: (chunk: string) => void) {
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      this.text = (this.text + chunk).slice(-TAIL_CHARS);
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
    // Terminal colours go whole: cleanMessage would only take their escape character.
    const lines = this.text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").split(/[\r\n]+/);
    const line = lines.reverse().find(part => /[\p{L}\p{N}]/u.test(part));
    return line === undefined ? undefined : cleanMessage(line, env);
  }
}
