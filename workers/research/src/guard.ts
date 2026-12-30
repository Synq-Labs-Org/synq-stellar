/**
 * Runs before any other code is loaded. From here on only frames reach the output, a crash is a code with no text,
 * and the ways out a program normally has are gone. The cage is the wall; this is the second one.
 */
import type { FromCage } from "@sync-stellar/assistant/shapes";

export type FailureCode = Extract<FromCage, { type: "failed" }>["code"];

const write = process.stdout.write.bind(process.stdout);
/** The names this process was started with, before they are thrown away. */
export const startedWith = Object.keys(process.env);
/** Set once the last frame has been said: the answer, or why there is none. */
let over = false;

export function send(frame: FromCage): void {
  if (over) return;
  if (frame.type === "answer") over = true;
  write(`${JSON.stringify(frame)}\n`);
}

/** A code, and the process ends. */
export function fail(code: FailureCode): void {
  if (over) return;
  over = true;
  // Should the line never drain, the process still ends.
  setTimeout(() => process.exit(1), 1_000);
  write(`${JSON.stringify({ type: "failed", code })}\n`, () => process.exit(0));
}

const silent = ((_: unknown, encoding?: unknown, done?: unknown) => {
  const callback = typeof encoding === "function" ? encoding : done;
  if (typeof callback === "function") process.nextTick(callback as () => void);
  return true;
}) as typeof process.stdout.write;
// `console` and warnings write through these too.
process.stdout.write = silent;
process.stderr.write = silent;
process.setUncaughtExceptionCaptureCallback(() => fail("CRASH"));
// Said here as well: a package with a handler of its own would otherwise keep a rejection to itself.
process.on("unhandledRejection", () => fail("CRASH"));

process.env = { MASTRA_TELEMETRY_DISABLED: "1" };
globalThis.fetch = () => Promise.reject(new Error("no network"));
for (const name of ["WebSocket", "EventSource", "XMLHttpRequest"]) Object.defineProperty(globalThis, name, { value: undefined, writable: true });
// Would hand out the real `fs` or `net`, past the stubs the build puts in.
process.getBuiltinModule = (() => undefined) as typeof process.getBuiltinModule;

const noCode = (): never => {
  throw new EvalError("no code from strings");
};
const NoFunction = new Proxy(Function, { apply: noCode, construct: noCode });
for (const sample of [function () {}, async () => {}, function* () {}, async function* () {}]) {
  Object.defineProperty(Object.getPrototypeOf(sample), "constructor", { value: NoFunction });
}
globalThis.Function = NoFunction;
globalThis.eval = noCode;
