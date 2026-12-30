/**
 * What happens when the node does not answer a read. A failure of the node, as opposed to an answer it gave, is marked
 * so that it can be told to a person as "could not be read", and a passing one is asked for once more. Nothing that
 * sends, and nothing that carries a signature, is ever asked twice.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { RpcPort } from "./client.ts";
import { gate, type Gate } from "./frugal.ts";

const SOCKET = new Set([
  "ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "EPIPE", "ENETUNREACH", "ERR_NETWORK",
  "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT",
]);

/**
 * A failure that asking again can answer differently: of the way to the node, or the node's own JSON-RPC internal and
 * server errors (-32603 and -32099 to -32000; the public node says "preflight queue full; retry later" this way). The
 * SDK throws a JSON-RPC error as a bare object. A simulation that ends in a contract's error is an answer, not this.
 */
export function transient(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { name?: unknown; message?: unknown; code?: unknown; cause?: unknown; response?: { status?: unknown } };
  if (!(error instanceof Error)) return typeof e.code === "number" && (e.code === -32603 || (e.code >= -32099 && e.code <= -32000));
  const status = e.response?.status;
  if (typeof status === "number") return status === 408 || status === 429 || status >= 500;
  const message = String(e.message);
  return SOCKET.has(String(e.code)) || e.name === "TimeoutError" || /^timeout of \d+ms exceeded$/.test(message)
    || message === "fetch failed" || (!!e.cause && transient(e.cause));
}

const failures = new WeakSet<object>();

/** True of what a read of the node threw because the node did not answer it. */
export const unanswered = (error: unknown): boolean => typeof error === "object" && error !== null && failures.has(error);

/** The SDK's own "there is no such entry", which is an answer. */
const absent = (error: unknown): boolean =>
  (error as { code?: unknown } | null)?.code === 404 || (error instanceof Error && error.message.startsWith("Account not found"));

/** A simulation of a transaction that nobody has signed, neither the envelope nor an authorisation inside it. */
function unsigned(args: unknown[]): boolean {
  const tx = args[0] as { signatures?: unknown[]; operations?: { auth?: { credentials?: { type?: string; value?: unknown } }[] }[] } | undefined;
  return !tx?.signatures?.length && !tx?.operations?.some((operation) => operation.auth?.length);
}

const READ_METHODS = ["getNetwork", "getAccount", "getHealth", "getLatestLedger", "getLedgerEntries", "getContractData", "simulateTransaction", "getTransaction", "getEvents"];
/** Of those, the ones asked once more after a passing failure. */
const REPEATED = new Set(["getAccount", "getHealth", "getLatestLedger", "getLedgerEntries", "getContractData", "simulateTransaction"]);
export const RETRY_PAUSE_MS = 300;

const action = new AsyncLocalStorage<Gate>();
/** How many reads one action may have in flight, however many parts of it ask at once. */
export const ACTION_READS = 6;
/** Runs one action, all of whose reads through a steady node then share one gate. */
export const asOneAction = <T>(work: () => T): T => action.run(gate(ACTION_READS), work);

/** The same node: a failed read is marked, and a passing failure of an unsigned read is read again, once. */
export function steady<S extends RpcPort>(server: S, pauseMs = RETRY_PAUSE_MS): S {
  return new Proxy(server, {
    get(target, name) {
      const value: unknown = Reflect.get(target, name, target);
      if (typeof value !== "function") return value;
      const real = value as (...args: unknown[]) => unknown;
      if (typeof name !== "string" || !READ_METHODS.includes(name)) return real.bind(target);
      return async (...args: unknown[]) => {
        for (let attempt = 1; ; attempt++) {
          try {
            // A place is held for the answer only, not through the pause before a second try.
            const slot = action.getStore();
            return await (slot ? slot(async () => real.apply(target, args)) : real.apply(target, args));
          } catch (error) {
            if (absent(error)) throw error;
            if (attempt === 1 && REPEATED.has(name) && (name !== "simulateTransaction" || unsigned(args)) && transient(error)) {
              await new Promise((done) => setTimeout(done, pauseMs));
              continue;
            }
            const failure = typeof error === "object" && error !== null ? error : new Error(String(error));
            failures.add(failure);
            throw failure;
          }
        }
      };
    },
  });
}
