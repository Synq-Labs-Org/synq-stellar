import { boundedLedgerMs, DEFAULT_LEDGER_MS, ledgersFor } from "@sync-stellar/domain";
import { Operation, SorobanDataBuilder, TransactionBuilder, Account, rpc, xdr } from "@stellar/stellar-sdk";
import type { Observed, ReadPort } from "./entries.ts";
import type { Role } from "./keys.ts";

export const DAY_LEDGERS = 17_280;
/**
 * The ledgers to count as one day, at the network's close time. Never fewer than at five seconds: the contracts' own
 * thresholds are ledger counts made at that figure.
 */
export const ledgersPerDay = (ledgerMs: number = DEFAULT_LEDGER_MS): number => Math.max(DAY_LEDGERS, ledgersFor(86_400, ledgerMs));

export interface RankedEntry extends Observed {
  readonly risk: "lost-sight" | "archived" | "expiring" | "ok" | "absent";
}

const RISK = ["lost-sight", "archived", "expiring", "ok", "absent"] as const;
const WEIGHT: Record<Role, number> = { balance: 0, accounting: 0, instance: 1, code: 1, position: 1, guard: 2, record: 3 };

/** Most at risk first: unreadable, then archived, then soonest to lapse; funds before bookkeeping. */
export function rank(entries: readonly Observed[], warnBelow: number): RankedEntry[] {
  return entries.map((e): RankedEntry => ({
    ...e,
    risk: e.state === "unknown" || (e.state === "absent" && e.required) ? "lost-sight"
      : e.state === "absent" ? "absent"
      : e.state === "archived" ? "archived"
      : e.remaining! < warnBelow ? "expiring" : "ok",
  })).sort((a, b) => RISK.indexOf(a.risk) - RISK.indexOf(b.risk)
    || (a.priority ?? WEIGHT[a.role]) - (b.priority ?? WEIGHT[b.role])
    || WEIGHT[a.role] - WEIGHT[b.role]
    || (a.remaining ?? 0) - (b.remaining ?? 0)
    || a.label.localeCompare(b.label));
}

/** Per-transaction limits, from the network's config settings. */
export interface Limits {
  readonly footprintEntries: number;
  readonly writeEntries: number;
  readonly writeBytes: number;
  readonly diskReadEntries: number;
  readonly diskReadBytes: number;
  /** Longest lifetime an entry may be given, in ledgers after the current one. */
  readonly maxExtendTo: number;
  /** The network's target close time; five seconds where the node does not give it. */
  readonly ledgerMs?: number;
}

export async function readLimits(server: ReadPort): Promise<Limits> {
  const ids = ["configSettingContractLedgerCostV0", "configSettingContractLedgerCostExtV0", "configSettingStateArchival", "configSettingScpTiming"] as const;
  const answer = await server.getLedgerEntries(...ids.map((id) =>
    xdr.LedgerKey.configSetting(new xdr.LedgerKeyConfigSetting({ configSettingId: xdr.ConfigSettingId[id] }))));
  const settings = Object.assign({}, ...answer.entries.map((e) => (e.val.toJson() as { config_setting: object }).config_setting)) as {
    contract_ledger_cost_v0: Record<"tx_max_write_ledger_entries" | "tx_max_write_bytes" | "tx_max_disk_read_entries" | "tx_max_disk_read_bytes", number>;
    contract_ledger_cost_ext_v0: { tx_max_footprint_entries: number };
    state_archival: { max_entry_ttl: number };
    scp_timing?: { ledger_target_close_time_milliseconds: number };
  };
  const cost = settings.contract_ledger_cost_v0;
  return {
    footprintEntries: settings.contract_ledger_cost_ext_v0.tx_max_footprint_entries,
    writeEntries: cost.tx_max_write_ledger_entries,
    writeBytes: cost.tx_max_write_bytes,
    diskReadEntries: cost.tx_max_disk_read_entries,
    diskReadBytes: cost.tx_max_disk_read_bytes,
    maxExtendTo: settings.state_archival.max_entry_ttl - 1,
    ledgerMs: boundedLedgerMs(Number(settings.scp_timing?.ledger_target_close_time_milliseconds)),
  };
}

export interface Batch {
  readonly kind: "restore" | "extend";
  readonly entries: readonly RankedEntry[];
  /** For `extend`: the lifetime requested, in ledgers. */
  readonly extendTo: number | null;
}

export interface Plan {
  readonly batches: readonly Batch[];
  /** Entries no transaction can carry. */
  readonly oversize: readonly RankedEntry[];
}

export interface PlanOptions {
  readonly limits: Limits;
  readonly warnBelow?: number;
  readonly extendTo?: number;
  /** Also extend entries of shared protocols. Archived ones are restored regardless. */
  readonly extendShared?: boolean;
}

/**
 * Restores come first. A restored entry only gets the network minimum lifetime, so scan again after the
 * restores are confirmed and plan its extension then.
 */
export function buildPlan(entries: readonly Observed[], options: PlanOptions): Plan {
  const { limits } = options;
  const day = ledgersPerDay(limits.ledgerMs);
  const warnBelow = options.warnBelow ?? 14 * day;
  const extendTo = Math.min(options.extendTo ?? 120 * day, limits.maxExtendTo);
  if (extendTo < warnBelow) throw new RangeError("extendTo is below the warning threshold");
  const ranked = rank(entries, warnBelow);
  const oversize: RankedEntry[] = [];
  const pack = (kind: Batch["kind"], list: readonly RankedEntry[]): Batch[] => {
    // A restore reads from disk and writes; an extension only reads.
    const maxEntries = kind === "restore"
      ? Math.min(limits.writeEntries, limits.diskReadEntries, limits.footprintEntries)
      : Math.min(limits.diskReadEntries, limits.footprintEntries);
    const maxBytes = kind === "restore" ? Math.min(limits.writeBytes, limits.diskReadBytes) : limits.diskReadBytes;
    const batches: RankedEntry[][] = [];
    let used = 0;
    for (const e of list) {
      if (e.size > maxBytes) { oversize.push(e); continue; }
      const last = batches.at(-1);
      if (last && last.length < maxEntries && used + e.size <= maxBytes) { last.push(e); used += e.size; }
      else { batches.push([e]); used = e.size; }
    }
    return batches.map((b) => ({ kind, entries: b, extendTo: kind === "extend" ? extendTo : null }));
  };
  return {
    batches: [
      ...pack("restore", ranked.filter((e) => e.risk === "archived")),
      ...pack("extend", ranked.filter((e) => e.risk === "expiring" && (options.extendShared || !e.shared))),
    ],
    oversize,
  };
}

export interface UnsignedTransaction {
  readonly kind: Batch["kind"];
  readonly labels: readonly string[];
  /** null when simulation failed: there is then nothing that should be signed. */
  readonly xdr: string | null;
  readonly feeStroops: bigint | null;
  readonly error: string | null;
}

/** Simulates each batch for its resources and fee. Returns unsigned envelopes with consecutive sequence numbers. */
export async function buildTransactions(server: ReadPort, plan: Plan, options: {
  readonly source: string;
  readonly networkPassphrase: string;
  readonly timeoutSeconds?: number;
}): Promise<UnsignedTransaction[]> {
  if (plan.batches.length === 0) return [];
  let sequence = (await server.getAccount(options.source)).sequenceNumber();
  const out: UnsignedTransaction[] = [];
  for (const batch of plan.batches) {
    const footprint = new SorobanDataBuilder();
    const keys = batch.entries.map((e) => e.key);
    if (batch.kind === "restore") footprint.setReadWrite(keys);
    else footprint.setReadOnly(keys);
    const account = new Account(options.source, sequence);
    const tx = new TransactionBuilder(account, { fee: "100", networkPassphrase: options.networkPassphrase })
      .setSorobanData(footprint.build())
      .addOperation(batch.kind === "restore" ? Operation.restoreFootprint({}) : Operation.extendFootprintTtl({ extendTo: batch.extendTo! }))
      .setTimeout(options.timeoutSeconds ?? 300)
      .build();
    const labels = batch.entries.map((e) => e.label);
    const simulation = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(simulation)) {
      out.push({ kind: batch.kind, labels, xdr: null, feeStroops: null, error: simulation.error.slice(0, 500) });
      continue;
    }
    const ready = rpc.assembleTransaction(tx, simulation).build();
    sequence = account.sequenceNumber();
    out.push({ kind: batch.kind, labels, xdr: ready.toXdr(), feeStroops: BigInt(ready.fee), error: null });
  }
  return out;
}
