// Code Mode: run a short script with a synchronous ticket.call(op, args) API.
// The host side uses the quickjs-emscripten asyncify build, so each call awaits the database while
// the script sees a plain synchronous function. The caller wraps the whole run in one transaction.
import { newQuickJSAsyncWASMModule, type QuickJSAsyncWASMModule } from "quickjs-emscripten";
import { RequestError } from "./auth";

const bootstrap = `
(() => {
  const call = globalThis.__ticketCall;
  const stringify = JSON.stringify;
  const parse = JSON.parse;
  delete globalThis.__ticketCall;
  Object.defineProperty(globalThis, "ticket", {
    value: Object.freeze({
      call: (operation, args = {}) => parse(call(operation, stringify(args)))
    })
  });
})();
`;

export const LIMITS = { calls: 32, cpuMs: 100, wallMs: 2000, bytes: 256 * 1024, source: 8192 };
/** Scripts that may wait for a free interpreter; more are refused with 503 instead of piling up. */
export const MAX_WAITING = 64;

/**
 * An asyncify WebAssembly module can only have one suspended host call at a time, so concurrent
 * scripts each borrow their own module from a small pool.
 */
export class CodeEngine {
  private idle: QuickJSAsyncWASMModule[] = [];
  private created = 0;
  private waiting: ((module: QuickJSAsyncWASMModule) => void)[] = [];

  constructor(private size = 4, private maxWaiting = MAX_WAITING) {}

  private async acquire(): Promise<QuickJSAsyncWASMModule> {
    const ready = this.idle.pop();
    if (ready) return ready;
    if (this.created < this.size) {
      this.created++;
      try { return await newQuickJSAsyncWASMModule(); }
      catch (error) { this.created--; throw error; }
    }
    if (this.waiting.length >= this.maxWaiting) throw new RequestError(503, "Code Mode is busy; retry shortly");
    return new Promise(resolve => this.waiting.push(resolve));
  }

  private release(module: QuickJSAsyncWASMModule) {
    const next = this.waiting.shift();
    if (next) next(module);
    else this.idle.push(module);
  }

  /** Validate the source before taking a module or opening a transaction. */
  static check(source: unknown): string {
    if (typeof source !== "string" || !source.trim() || source.length > LIMITS.source) {
      throw new RequestError(400, "Provide JavaScript code up to 8192 characters");
    }
    return source;
  }

  /**
   * Take an interpreter first, then let `around` open the transaction the script runs in, so a
   * script waiting for an interpreter never holds a database connection.
   */
  async run<R>(source: string, operations: ReadonlySet<string>,
               call: (name: string, args: unknown) => Promise<unknown>,
               around: (body: () => Promise<{ results: { operation: string; result: unknown }[] }>) => Promise<R>
                 = body => body() as Promise<R>): Promise<R> {
    const module = await this.acquire();
    try { return await around(() => execute(module, source, operations, call)); }
    finally { this.release(module); }
  }
}

async function execute(module: QuickJSAsyncWASMModule, source: string, operations: ReadonlySet<string>,
                       call: (name: string, args: unknown) => Promise<unknown>) {
  const started = performance.now();
  let waited = 0;
  // CPU budget excludes time spent waiting for the database; the wall clock bounds everything.
  const overBudget = () => {
    const now = performance.now();
    return now - started - waited >= LIMITS.cpuMs || now - started >= LIMITS.wallMs;
  };
  // The context owns its runtime; disposing a separately created async runtime trips a host-ref bug.
  const context = module.newContext();
  const runtime = context.runtime;
  runtime.setMemoryLimit(8 * 1024 * 1024);
  runtime.setMaxStackSize(256 * 1024);
  runtime.setInterruptHandler(overBudget);
  const results: { operation: string; result: unknown }[] = [];
  let bytes = 0;
  let failure: unknown;
  try {
    const callback = context.newAsyncifiedFunction("__ticketCall", async (operation, args) => {
      if (failure) return context.undefined;
      try {
        if (results.length >= LIMITS.calls || overBudget()) {
          throw new RequestError(400, "Code Mode budget exceeded");
        }
        if (context.typeof(operation) !== "string" || context.typeof(args) !== "string") {
          throw new RequestError(400, "Expected an operation name and JSON arguments");
        }
        const name = context.getString(operation);
        if (!operations.has(name)) throw new RequestError(400, "Unknown ticket operation");
        const parsed = JSON.parse(context.getString(args));
        const before = performance.now();
        let value: unknown;
        try { value = await call(name, parsed); }
        finally { waited += performance.now() - before; }
        const encoded = JSON.stringify(value);
        bytes += Buffer.byteLength(encoded) + Buffer.byteLength(name);
        if (bytes > LIMITS.bytes) throw new RequestError(400, "Code Mode response exceeds 256 KiB");
        results.push({ operation: name, result: value });
        return context.newString(encoded);
      } catch (error) {
        failure = error;
        return context.undefined;
      }
    });
    context.setProp(context.global, "__ticketCall", callback);
    callback.dispose();
    context.unwrapResult(await context.evalCodeAsync(bootstrap)).dispose();
    const outcome = await context.evalCodeAsync(source, "ticket-code.js");
    // No pending promise jobs are run. Calls must complete synchronously.
    const rejected = Boolean(outcome.error);
    if (outcome.error) outcome.error.dispose();
    else if (outcome.value) outcome.value.dispose();
    if (failure instanceof SyntaxError) throw new RequestError(400, "Tool arguments must be valid JSON");
    if (failure) throw failure;
    if (rejected || overBudget()) throw new RequestError(400, "Code failed or exceeded its budget");
    if (runtime.hasPendingJob()) throw new RequestError(400, "Asynchronous scripts are not supported");
    if (!results.length) throw new RequestError(400, "Call at least one ticket operation synchronously");
    return { results };
  } finally {
    context.dispose();
  }
}
