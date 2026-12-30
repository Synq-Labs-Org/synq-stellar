/**
 * Reading less and waiting less, without reading anything older. Nothing here keeps an answer once it has been given:
 * every helper only shares, orders or bounds calls that are in flight at the same time.
 */
import type { rpc } from "@stellar/stellar-sdk";
import type { RpcPort } from "./client.ts";

/**
 * Independent reads made at once. All are waited for, so none is left to reject unhandled, and the failure reported is
 * the first in the order given: the one that the same reads made one after another would have reported.
 */
export async function together<T extends readonly unknown[]>(reads: { readonly [K in keyof T]: Promise<T[K]> }): Promise<T> {
  const settled = await Promise.allSettled(reads as readonly Promise<unknown>[]);
  const failed = settled.find((s) => s.status === "rejected");
  if (failed) throw (failed as PromiseRejectedResult).reason;
  return settled.map((s) => (s as PromiseFulfilledResult<unknown>).value) as unknown as T;
}

/**
 * A read started now and judged later: waiting for it never rejects, and what it answered or threw comes out when the
 * returned function is called. For reads made at once whose answers must be looked at in a fixed order.
 */
export const outcome = <T>(read: Promise<T>): Promise<() => T> =>
  read.then((value) => () => value, (error: unknown) => () => { throw error; });

/** Lets at most `limit` calls run at once; the rest wait their turn. */
export type Gate = <T>(call: () => Promise<T>) => Promise<T>;
export function gate(limit = 6): Gate {
  const waiting: (() => void)[] = [];
  let busy = 0;
  return async <T>(call: () => Promise<T>): Promise<T> => {
    // The place of a finished call is handed straight to the next one waiting, so the count never passes the limit.
    if (busy >= limit) await new Promise<void>((free) => waiting.push(free));
    else busy++;
    try {
      return await call();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else busy--;
    }
  };
}

/**
 * `getLatestLedger` answers with the whole ledger's metadata, hundreds of kilobytes, of which only the number and the
 * close time are used here. `getHealth` says both in two hundred bytes, from the same node's same history. A node that
 * does not give both, does not call itself healthy or answers with a JSON-RPC error (as an unhealthy one does) is asked
 * the long way. A failure to reach the node at all is passed on.
 */
export function lightLedger<S extends RpcPort>(server: S): S {
  const latest = async (): Promise<rpc.Api.GetLatestLedgerResponse> => {
    let health: unknown;
    try {
      health = await server.getHealth();
    } catch (error) {
      if (error instanceof Error || typeof (error as { code?: unknown } | null)?.code !== "number") throw error;
      return server.getLatestLedger();
    }
    const found = health as unknown as { status?: unknown; latestLedger?: unknown; latestLedgerCloseTime?: unknown };
    const sequence = Number(found.latestLedger);
    const closeTime = Number(found.latestLedgerCloseTime);
    if (found.status !== "healthy" || !Number.isSafeInteger(sequence) || sequence <= 0 || !Number.isSafeInteger(closeTime) || closeTime <= 0) {
      return server.getLatestLedger();
    }
    // Nothing that is given this port reads the id, the protocol version or the metadata.
    return { sequence, closeTime: String(closeTime) } as unknown as rpc.Api.GetLatestLedgerResponse;
  };
  return override(server, { getLatestLedger: latest });
}

/** The methods an action's reads go through. Sending is never touched. */
const READS = ["getNetwork", "getLatestLedger", "getContractData", "getLedgerEntries", "simulateTransaction"] as const;

/**
 * A call's arguments by content, or null where the content cannot be told, and then the call is shared with no other.
 */
function keyOf(value: unknown): string | null {
  if (value === null || typeof value !== "object") {
    return typeof value === "function" || typeof value === "symbol" ? null : `${typeof value}:${JSON.stringify(String(value))}`;
  }
  const own = value as { toXdr?: (format: "base64") => string; toString: () => string };
  if (typeof own.toXdr === "function") return `xdr:${own.toXdr("base64")}`;
  const plain = Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null;
  if (!plain) return own.toString === Object.prototype.toString ? null : `text:${JSON.stringify(String(own))}`;
  const parts = Object.keys(value).sort().map((name) => {
    const part = keyOf((value as Record<string, unknown>)[name]);
    return part === null ? null : `${JSON.stringify(name)}:${part}`;
  });
  return parts.includes(null) ? null : `${Array.isArray(value) ? "list" : "map"}:{${parts.join(",")}}`;
}

/**
 * One action's view of a node: its reads pass the gate, and reads that are identical and in flight at the same moment
 * are asked once. An answer is forgotten as soon as it arrives. Made anew for each action; actions that read two views
 * at once give both the same gate.
 */
export function frugal<S extends object>(server: S, slot: Gate = gate()): S {
  const flying = new Map<string, Promise<unknown>>();
  const replaced: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
  for (const method of READS) {
    const real = (server as Record<string, unknown>)[method];
    if (typeof real !== "function") continue;
    replaced[method] = (...args: unknown[]) => {
      const ask = () => slot(() => (real as (...a: unknown[]) => Promise<unknown>).apply(server, args));
      const content = keyOf(args);
      if (content === null) return ask();
      const key = `${method} ${content}`;
      let found = flying.get(key);
      if (!found) {
        found = ask().finally(() => flying.delete(key));
        flying.set(key, found);
      }
      return found;
    };
  }
  return override(server, replaced);
}

/** The same object with some methods replaced; every other one still acts on the original. */
function override<S extends object>(server: S, replaced: object): S {
  return new Proxy(server, {
    get(target, name) {
      if (Object.hasOwn(replaced, name)) return (replaced as Record<PropertyKey, unknown>)[name];
      const value: unknown = Reflect.get(target, name, target);
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}
