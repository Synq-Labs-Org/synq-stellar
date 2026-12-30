/**
 * Adapter availability. The supervisor declares what it expects; anything absent, unhealthy, failing or fixture-backed
 * is reported as not available, with a reason, and nothing is substituted for it.
 */
import { Refusal } from "@sync-stellar/domain";
import type { Health } from "@sync-stellar/plugin-sdk";
import type { ReadCapability } from "./capability.ts";
import { stamp, type Origin, type SourceClass, type Sourced } from "./provenance.ts";

export interface Expected {
  readonly id: string;
  readonly capability: ReadCapability;
  /** Without a required source there is no plan at all. */
  readonly required: boolean;
  /** Set for a venue rate source; the pool is left out of planning when the source is unavailable. */
  readonly pool?: string;
}

/** The facts every decision needs. A venue adds one optional source per pool, carrying its rate quote. */
export const REQUIRED_SOURCES: readonly Expected[] = Object.freeze([
  { id: "mandate", capability: "read:mandate", required: true },
  { id: "vault", capability: "read:vault", required: true },
  { id: "lease", capability: "read:mandate", required: true },
  { id: "market-snapshot", capability: "read:market", required: true },
] as const);

export interface Adapter {
  readonly id: string;
  readonly sourceClass: SourceClass;
  readonly origin: Origin;
  readonly costUnits: number;
  health(signal: AbortSignal): Promise<Health>;
  read(signal: AbortSignal): Promise<unknown>;
}

export type CapabilityState = "AVAILABLE" | "DEGRADED" | "UNAVAILABLE";
export interface CapabilityStatus {
  readonly id: string;
  readonly capability: ReadCapability;
  readonly required: boolean;
  readonly status: CapabilityState;
  readonly reasons: readonly string[];
}

/** Provider text can carry URLs or credentials, so only code-shaped reasons are kept. */
const CODE = /^[A-Z]{1,16}(_[A-Z]{1,16}){0,5}$/;
export const reasonCode = (text: string): string => {
  const last = text.slice(text.lastIndexOf(": ") + 1).trim();
  return CODE.test(last) ? last : "UNSPECIFIED";
};
export const errorCode = (error: unknown, fallback = "SOURCE_FAILED"): string =>
  (error instanceof Refusal && CODE.test(error.code) ? error.code : fallback);

export interface AdapterSet {
  readonly statuses: () => readonly CapabilityStatus[];
  readonly expected: readonly Expected[];
  /** Probes health. Call once before reading. */
  probe(signal: AbortSignal): Promise<void>;
  cost(id: string): number;
  read(id: string, signal: AbortSignal): Promise<Sourced>;
}

export function adapterSet(
  expected: readonly Expected[], adapters: readonly Adapter[], mode: "LIVE" | "TEST_FIXTURE" = "LIVE",
): AdapterSet {
  const byId = new Map(adapters.map((a) => [a.id, a]));
  const status = new Map<string, CapabilityStatus>();
  const set = (e: Expected, state: CapabilityState, reasons: readonly string[]): void => {
    status.set(e.id, Object.freeze({
      id: e.id, capability: e.capability, required: e.required, status: state, reasons: Object.freeze([...reasons]),
    }));
  };
  for (const e of expected) set(e, "UNAVAILABLE", ["ADAPTER_MISSING"]);

  const find = (id: string): { e: Expected; a: Adapter | undefined } => {
    const e = expected.find((x) => x.id === id);
    if (!e) throw new Refusal("CAPABILITY_UNKNOWN");
    return { e, a: byId.get(id) };
  };

  return {
    expected,
    statuses: () => expected.map((e) => status.get(e.id)!),
    async probe(signal) {
      await Promise.all(expected.map(async (e) => {
        const a = byId.get(e.id);
        if (!a) return;
        if (a.origin !== "LIVE" && mode !== "TEST_FIXTURE") return set(e, "UNAVAILABLE", ["FIXTURE_REFUSED"]);
        try {
          const health = await abortable(signal, () => a.health(signal));
          if (health.status === "ENABLED") return set(e, "AVAILABLE", []);
          set(e, "UNAVAILABLE", [health.status, ...health.reasons.map(reasonCode)]);
        } catch (error) {
          set(e, "UNAVAILABLE", [errorCode(error, "PROBE_FAILED")]);
        }
      }));
    },
    cost: (id) => find(id).a?.costUnits ?? 0,
    async read(id, signal) {
      const { e, a } = find(id);
      const current = status.get(id)!;
      if (!a || current.status !== "AVAILABLE") {
        throw new Refusal("CAPABILITY_UNAVAILABLE", { id, reasons: current.reasons.join(",") });
      }
      try {
        const raw = await abortable(signal, () => a.read(signal));
        if (raw === null || raw === undefined) throw new Refusal("DATA_MISSING");
        return stamp(a.id, a.sourceClass, a.origin, raw);
      } catch (error) {
        if (!signal.aborted) set(e, "DEGRADED", [errorCode(error, "READ_FAILED")]);
        throw new Refusal("CAPABILITY_UNAVAILABLE", { id, reasons: errorCode(error, "READ_FAILED") });
      }
    },
  };
}

/** Stops waiting when the signal aborts, even if the callee ignores it. */
export function abortable<T>(signal: AbortSignal, start: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = (): void => reject(new Refusal(signal.reason === "TIMED_OUT" ? "TIME_LIMIT" : "CANCELLED"));
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    Promise.resolve().then(start).then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}
