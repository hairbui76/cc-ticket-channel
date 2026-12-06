// Code Mode: run a short script with a synchronous ticket.call(op, args) API.
// The host side uses the quickjs-emscripten asyncify build, so each call awaits the database while
// the script sees a plain synchronous function. The caller wraps the whole run in one transaction.
// With `isolatedCalls` the caller also runs each call in its own savepoint: a call refused by the
// broker (a RequestError with a 4xx status) then throws a catchable TicketError {status, message}
// into the script and the batch goes on. Without it (and for every other failure) the first error
// ends the script and the caller rolls the whole batch back.
import { newQuickJSAsyncWASMModule, type QuickJSAsyncWASMModule, type QuickJSHandle } from "quickjs-emscripten";
import { RequestError } from "./auth";

// The bootstrap runs before the script and evaluates to the refusal factory, which the host keeps
// (the script never sees it). The factory uses the Error and Object.defineProperty captured here and
// defines name, message and status as own data properties, so no setter or accessor the script
// installs later (on Error.prototype, say) can change or hide them. The descriptors have a null
// prototype (the __proto__ literal syntax, no lookup), so defineProperty reads no field (get, value,
// ...) a script installed on Object.prototype.
const bootstrap = `
(() => {
  const call = globalThis.__ticketCall;
  const stringify = JSON.stringify;
  const parse = JSON.parse;
  const NativeError = Error;
  const define = Object.defineProperty;
  delete globalThis.__ticketCall;
  define(globalThis, "ticket", {
    value: Object.freeze({
      // A refused call throws (from the host) an Error with status and message; a fatal failure
      // returns undefined, so parse throws and the batch fails whatever the script catches.
      call: (operation, args = {}) => parse(call(operation, stringify(args)))
    })
  });
  return (status, message) => {
    const error = new NativeError(message);
    define(error, "name", { __proto__: null, value: "TicketError", writable: true, enumerable: false, configurable: true });
    define(error, "message", { __proto__: null, value: message, writable: true, enumerable: false, configurable: true });
    define(error, "status", { __proto__: null, value: status, writable: true, enumerable: true, configurable: true });
    return error;
  };
})();
`;

export const LIMITS = { calls: 32, cpuMs: 100, wallMs: 2000, bytes: 256 * 1024, source: 8192 };
/** One entry per call: its result, or (only with isolatedCalls) the refusal the script was thrown. */
export type CallResult = { operation: string; result: unknown } | { operation: string; error: { status: number; message: string } };
export type RunOptions = {
  /**
   * The caller runs each call() in its own savepoint and undoes that call's writes and pushes when
   * it rejects, leaving the transaction usable. Only then may a refused call be caught by the script.
   */
  isolatedCalls?: boolean;
};

/**
 * A refusal the script may catch: a broker RequestError with a 4xx status (not 401) from call()
 * itself. The engine's own errors (budget, size, unknown operation, bad arguments), 5xx (write
 * queue full, blocked or timed out) and any other error (a database error) stay fatal.
 */
export function catchable(error: unknown): error is RequestError {
  return error instanceof RequestError && error.status >= 400 && error.status < 500 && error.status !== 401;
}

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
               around: (body: () => Promise<{ results: CallResult[] }>) => Promise<R>
                 = body => body() as Promise<R>, options: RunOptions = {}): Promise<R> {
    const module = await this.acquire();
    try { return await around(() => execute(module, source, operations, call, options.isolatedCalls === true)); }
    finally { this.release(module); }
  }
}

async function execute(module: QuickJSAsyncWASMModule, source: string, operations: ReadonlySet<string>,
                       call: (name: string, args: unknown) => Promise<unknown>, isolated: boolean) {
  // The engine's own setup (a new context and the bootstrap, slow on a cold or busy broker) is
  // bounded by the wall clock alone; the script's budget starts once the script itself starts
  // (so a batch is bounded by at most two wallMs, well inside the write queue's job timeout).
  const setup = performance.now();
  let started = setup;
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
  runtime.setInterruptHandler(() => performance.now() - setup >= LIMITS.wallMs);
  const results: CallResult[] = [];
  let bytes = 0;
  let failure: unknown;
  let refusal: QuickJSHandle | undefined;
  const tooLarge = () => new RequestError(400, "Code Mode response exceeds 256 KiB");
  // The error objects thrown into the script for catchable refusals, so an uncaught one fails the
  // batch with the broker's own error (status and body), exactly as before isolated calls.
  const thrown: { handle: QuickJSHandle; error: RequestError }[] = [];
  try {
    const callback = context.newAsyncifiedFunction("__ticketCall", async (operation, args) => {
      if (failure) return context.undefined;
      try {
        // A caught refusal counts toward the size once the script goes on past it (here, or when the
        // script ends); an uncaught one fails the batch with the broker's own error instead.
        if (bytes > LIMITS.bytes) throw tooLarge();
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
        catch (error) {
          if (!isolated || !catchable(error)) throw error;
          const entry = { status: error.status, message: error.message };
          bytes += Buffer.byteLength(JSON.stringify(entry)) + Buffer.byteLength(name);
          results.push({ operation: name, error: entry });
          const status = context.newNumber(error.status);
          const text = context.newString(error.message);
          const made = context.callFunction(refusal!, context.undefined, status, text);
          status.dispose();
          text.dispose();
          // The factory was stopped (budget or memory): the script cannot catch the refusal.
          if (made.error) { made.error.dispose(); throw error; }
          const handle = made.value;
          thrown.push({ handle: handle.dup(), error });
          return { error: handle };
        }
        finally { waited += performance.now() - before; }
        const encoded = JSON.stringify(value);
        bytes += Buffer.byteLength(encoded) + Buffer.byteLength(name);
        if (bytes > LIMITS.bytes) throw tooLarge();
        results.push({ operation: name, result: value });
        return context.newString(encoded);
      } catch (error) {
        failure = error;
        return context.undefined;
      }
    });
    context.setProp(context.global, "__ticketCall", callback);
    callback.dispose();
    const booted = await context.evalCodeAsync(bootstrap);
    if (booted.error) {
      // Interrupted by the setup deadline on a starved broker (or the bootstrap failed): retryable, nothing written.
      console.error(`Code Mode bootstrap failed: ${JSON.stringify(context.dump(booted.error))}`);
      booted.error.dispose();
      throw new RequestError(503, "Code Mode is busy; retry shortly");
    }
    refusal = booted.value;
    started = performance.now();
    runtime.setInterruptHandler(overBudget);
    const outcome = await context.evalCodeAsync(source, "ticket-code.js");
    // No pending promise jobs are run. Calls must complete synchronously.
    const rejected = Boolean(outcome.error);
    const uncaught = outcome.error && thrown.find(t => context.sameValue(t.handle, outcome.error!))?.error;
    if (outcome.error) outcome.error.dispose();
    else if (outcome.value) outcome.value.dispose();
    // An uncaught refusal comes first: it was created before any fatal failure (after one, no call
    // reaches the broker), and without isolated calls it would have ended the batch right there.
    if (uncaught) throw uncaught;
    if (failure instanceof SyntaxError) throw new RequestError(400, "Tool arguments must be valid JSON");
    if (failure) throw failure;
    if (bytes > LIMITS.bytes) throw tooLarge();
    if (rejected || overBudget()) throw new RequestError(400, "Code failed or exceeded its budget");
    if (runtime.hasPendingJob()) throw new RequestError(400, "Asynchronous scripts are not supported");
    if (!results.length) throw new RequestError(400, "Call at least one ticket operation synchronously");
    return { results };
  } finally {
    for (const t of thrown) t.handle.dispose();
    refusal?.dispose();
    context.dispose();
  }
}
