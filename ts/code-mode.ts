import type { QuickJSWASMModule } from "quickjs-emscripten";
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

export function executeCode(
  engine: QuickJSWASMModule,
  source: unknown,
  operations: ReadonlySet<string>,
  call: (name: string, args: unknown) => unknown,
) {
  if (typeof source !== "string" || !source.trim() || source.length > 8192) {
    throw new RequestError(400, "Provide JavaScript code up to 8192 characters");
  }
  const deadline = performance.now() + 100;
  const runtime = engine.newRuntime();
  runtime.setMemoryLimit(8 * 1024 * 1024);
  runtime.setMaxStackSize(256 * 1024);
  runtime.setInterruptHandler(() => performance.now() >= deadline);
  const context = runtime.newContext();
  const results: { operation: string; result: unknown }[] = [];
  let bytes = 0;
  let failure: unknown;
  try {
    const callback = context.newFunction("__ticketCall", (operation, args) => {
      if (failure) return context.undefined;
      try {
        if (results.length >= 32 || performance.now() >= deadline) {
          throw new RequestError(400, "Code Mode budget exceeded");
        }
        if (context.typeof(operation) !== "string" || context.typeof(args) !== "string") {
          throw new RequestError(400, "Expected an operation name and JSON arguments");
        }
        const name = context.getString(operation);
        if (!operations.has(name)) throw new RequestError(400, "Unknown ticket operation");
        const value = call(name, JSON.parse(context.getString(args)));
        const encoded = JSON.stringify(value);
        bytes += Buffer.byteLength(encoded) + Buffer.byteLength(name);
        if (bytes > 256 * 1024) throw new RequestError(400, "Code Mode response exceeds 256 KiB");
        results.push({ operation: name, result: value });
        return context.newString(encoded);
      } catch (error) {
        failure = error;
        return context.undefined;
      }
    });
    context.setProp(context.global, "__ticketCall", callback);
    callback.dispose();
    context.unwrapResult(context.evalCode(bootstrap)).dispose();
    const outcome = context.evalCode(source, "ticket-code.js");
    // No pending promise jobs are run. Calls must complete synchronously.
    const rejected = Boolean(outcome.error);
    if (outcome.error) outcome.error.dispose();
    else if (outcome.value) outcome.value.dispose();
    if (failure instanceof SyntaxError) throw new RequestError(400, "Tool arguments must be valid JSON");
    if (failure) throw failure;
    if (rejected || performance.now() > deadline) {
      throw new RequestError(400, "Code failed or exceeded its budget");
    }
    if (runtime.hasPendingJob()) throw new RequestError(400, "Asynchronous scripts are not supported");
    if (!results.length) throw new RequestError(400, "Call at least one ticket operation synchronously");
    return { results };
  } finally {
    context.dispose();
    runtime.dispose();
  }
}
