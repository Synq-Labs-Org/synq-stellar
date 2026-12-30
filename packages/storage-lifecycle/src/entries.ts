import { scValToNative, type rpc, type xdr } from "@stellar/stellar-sdk";
import type { RpcPort } from "@sync-stellar/chain-stellar";
import type { Target } from "./keys.ts";

/** Everything this package asks of an RPC server. Nothing here can submit. */
export type ReadPort = Pick<RpcPort, "getLedgerEntries" | "simulateTransaction" | "getAccount">;

/** `absent` means the RPC has no such entry, live or archived. It never means zero or unused by itself. */
export type State = "live" | "archived" | "absent" | "unknown";

export interface Observed extends Target {
  readonly state: State;
  readonly liveUntil: number | null;
  /** Ledgers left after the latest one; negative when archived but the old expiry is still reported. */
  readonly remaining: number | null;
  readonly data: xdr.LedgerEntryData | null;
  readonly size: number;
}

const BATCH = 200;

export async function readEntries(server: ReadPort, targets: readonly Target[]): Promise<{ latestLedger: number; entries: Observed[] }> {
  const unique = [...new Map(targets.map((t) => [t.id, t])).values()];
  const found = new Map<string, rpc.Api.LedgerEntryResult>();
  let latestLedger: number | null = null;
  for (let i = 0; i < unique.length; i += BATCH) {
    const answer = await server.getLedgerEntries(...unique.slice(i, i + BATCH).map((t) => t.key));
    latestLedger = latestLedger === null ? answer.latestLedger : Math.max(latestLedger, answer.latestLedger);
    for (const e of answer.entries) found.set(e.key.toXdr("base64"), e);
  }
  if (latestLedger === null) throw new Error("nothing to read");
  const latest = latestLedger;
  return { latestLedger: latest, entries: unique.map((t) => observe(t, found.get(t.id), latest)) };
}

function observe(t: Target, e: rpc.Api.LedgerEntryResult | undefined, latest: number): Observed {
  if (!e) return { ...t, state: "absent", liveUntil: null, remaining: null, data: null, size: 0 };
  const size = e.val.toXdr().length + e.key.toXdr().length;
  // RPC reports an archived entry with liveUntilLedgerSeq 0; a missing field tells us nothing.
  const liveUntil = e.liveUntilLedgerSeq ?? null;
  if (liveUntil === null) return { ...t, state: "unknown", liveUntil, remaining: null, data: e.val, size };
  const state: State = liveUntil < latest ? "archived" : "live";
  return { ...t, state, liveUntil, remaining: liveUntil === 0 ? null : liveUntil - latest, data: e.val, size };
}

/** The stored value of a contract data entry, readable whether it is live or archived. */
export function valueOf(o: Observed | undefined): unknown {
  return o?.data?.type === "contractData" ? scValToNative(o.data.contractData.val) : undefined;
}

export interface InstanceInfo {
  /** null for a Stellar Asset Contract. */
  readonly wasmHash: Buffer | null;
  /** Instance storage by variant name. */
  readonly storage: ReadonlyMap<string, unknown>;
}

export function instanceOf(o: Observed | undefined): InstanceInfo | null {
  if (o?.data?.type !== "contractData") return null;
  const val = o.data.contractData.val;
  if (val.type !== "scvContractInstance") return null;
  const { executable, storage } = val.instance;
  const map = new Map<string, unknown>();
  for (const entry of storage ?? []) {
    const k = scValToNative(entry.key) as unknown;
    map.set(String(Array.isArray(k) ? k[0] : k), scValToNative(entry.val));
  }
  return { wasmHash: executable.type === "contractExecutableWasm" ? Buffer.from(executable.wasmHash.toXdr()) : null, storage: map };
}
