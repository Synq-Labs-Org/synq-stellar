/**
 * Scheduled storage upkeep for every contract the app depends on.
 *
 * Reads instances, shared code, group contracts, funded deposit receivers and the entries that hold or release money;
 * restores lapsed entries and extends those below the early threshold, whatever an exit needs first. One lock, one
 * transaction at a time, pending sends reconciled by hash, own source and its own daily/monthly ceilings. One bad entry
 * is skipped and named; a plan over a ceiling does its most urgent part. Off and dry run by default.
 */
import { randomUUID } from "node:crypto";
import { Account, Keypair, StrKey, TransactionBuilder, xdr, type Transaction, type rpc } from "@stellar/stellar-sdk";
import { createChainClient, type RpcPort } from "@sync-stellar/chain-stellar";
import { Refusal, TESTNET_PASSPHRASE } from "@sync-stellar/domain";
import { codeTargets, readEntries, valueOf, type Observed } from "./entries.ts";
import { balance, code, instance, type Role, type Target } from "./keys.ts";
import { accountEntries, assetVaultEntries, usdcVaultEntries, type MoneyEntries } from "./money.ts";
import { buildPlan, buildTransactions, DAY_LEDGERS, ledgersPerDay, readLimits, type Batch, type Limits, type Plan, type PlanOptions, type UnsignedTransaction } from "./plan.ts";
import { configFromEnv, validateConfig, type ContractRef, type UpkeepConfig } from "./upkeep-config.ts";
import {
  createMemoryUpkeepStore, createPostgresUpkeepStore, type PendingSend, type SendState, type UpkeepDb, type UpkeepStore,
} from "./upkeep-store.ts";

/** The one place the worker's upkeep sends. Its server comes from the chain client below, which refuses mainnet. */
export const upkeepTransport = {
  send: (server: RpcPort, tx: Transaction): Promise<rpc.Api.SendTransactionResponse> => server.sendTransaction(tx),
};

export type Alarm =
  | "CONFIG_INVALID" | "NETWORK_MISMATCH" | "FORBIDDEN_SOURCE" | "SIGNER_MISMATCH" | "SECRET_INVALID"
  | "DATABASE_UNREADABLE" | "NODE_UNREADABLE" | "UNKNOWN_LIFETIME" | "MISSING_ENTRY"
  | "PENDING_UNKNOWN" | "TRANSACTION_FAILED" | "TRANSACTION_EXPIRED" | "SEND_REJECTED"
  | "ACCOUNT_EMPTY" | "CEILING_DAILY" | "CEILING_MONTHLY" | "LOCK_LOST"
  | "INVENTORY_LIMITED" | "TRANSACTION_LIMIT" | "OVERSIZE" | "SIMULATION_FAILED"
  | "OUTCOME_UNKNOWN" | "ENTRIES_LAPSED" | "MONEY_UNREADABLE" | "UNACCOUNTED";

export interface UpkeepProblem {
  readonly code: "MISSING" | "UNKNOWN_LIFETIME" | "INVALID_TARGET" | "TRUNCATED" | "UNREADABLE_GROUP" | "UNACCOUNTED";
  readonly detail: string;
}

export interface InventoryRows {
  readonly groups: readonly {
    readonly groupId: string; readonly vault: string; readonly mandate: string; readonly authority: string;
    /** Everyone who ever was a member: a removed one may still hold shares. */
    readonly members?: readonly string[];
    /** Deposit intents not yet credited. */
    readonly intentIds?: readonly string[];
  }[];
  /** Groups that hold USDC, XLM or both. */
  readonly assetGroups?: readonly {
    readonly groupId: string; readonly vault: string; readonly mandate: string; readonly authority: string;
    readonly members: readonly string[];
    /** Withdrawal requests not yet paid out or cancelled. */
    readonly requests: readonly { readonly member: string; readonly id: string }[];
  }[];
  /** Of both kinds. */
  readonly totalGroups: number;
  readonly receivers: readonly { readonly receiver: string; readonly asset: string }[];
  readonly totalReceivers: number;
  readonly accounts: readonly string[];
  readonly totalAccounts: number;
}

export interface Inventory {
  readonly entries: readonly Observed[];
  readonly latestLedger: number;
  readonly problems: readonly UpkeepProblem[];
  readonly deferred: { readonly groups: number; readonly receivers: number; readonly accounts: number };
}

export interface UpkeepTransport {
  send(server: RpcPort, tx: Transaction): Promise<rpc.Api.SendTransactionResponse>;
}

export interface UpkeepDeps {
  readonly store: UpkeepStore;
  /** Needed for group, receiver and account discovery. Omit in fixtures that pass `inventoryRows`. */
  readonly db?: UpkeepDb | null;
  readonly inventoryRows?: InventoryRows;
  readonly server?: RpcPort;
  readonly limits?: Limits;
  readonly signer?: Keypair | (() => Keypair);
  readonly transport?: UpkeepTransport;
  readonly wait?: () => Promise<void>;
  readonly now?: () => Date;
  readonly log?: (line: string) => void;
}

export interface UpkeepResult {
  readonly status: "OFF" | "SKIPPED" | "DRY_RUN" | "OK" | "ALARM";
  readonly alarms: readonly Alarm[];
  readonly detail: string | null;
  readonly latestLedger: number | null;
  /** The network's close time, where this run read its settings. */
  readonly ledgerMs?: number;
  readonly entries: readonly { readonly label: string; readonly state: string; readonly liveUntil: number | null;
    readonly remaining: number | null; readonly role: Role; readonly shared: boolean; readonly priority: number | undefined }[];
  readonly planned: readonly { readonly kind: "restore" | "extend"; readonly labels: readonly string[] }[];
  readonly built: readonly { readonly kind: "restore" | "extend"; readonly labels: readonly string[];
    readonly feeStroops: bigint | null; readonly error: string | null; readonly unsignedXdr: string | null }[];
  readonly sent: readonly string[];
  readonly plannedStroops: bigint;
  readonly spentStroops: bigint;
  /** Entries planned but left for a later run, by a ceiling or the transaction limit. */
  readonly deferredEntries: readonly string[];
  readonly deferred: { readonly groups: number; readonly receivers: number; readonly accounts: number };
}

const EMPTY_DEFERRED = { groups: 0, receivers: 0, accounts: 0 } as const;
const POLL_WAIT_MS = 2_000;

function emptyResult(status: UpkeepResult["status"], alarm: Alarm | null = null, detail: string | null = null): UpkeepResult {
  return {
    status, alarms: alarm ? [alarm] : [], detail, latestLedger: null, entries: [], planned: [], built: [], sent: [],
    plannedStroops: 0n, spentStroops: 0n, deferredEntries: [], deferred: EMPTY_DEFERRED,
  };
}

function describeErrors(error: unknown): string {
  if (error instanceof Refusal) return error.message;
  if (error instanceof Error) return error.message.slice(0, 300);
  return "unknown error";
}

/** Reads the database rows the inventory needs. Any failure is a stop, never an empty inventory. */
export async function loadInventoryRows(
  db: UpkeepDb, config: Pick<UpkeepConfig, "maxGroups" | "maxReceivers" | "maxAccounts" | "includeGroups" | "includeReceivers" | "includeAccounts">,
): Promise<InventoryRows> {
  const count = async (sql: string): Promise<number> => {
    const result = await db.query(sql);
    return Number((result.rows[0] as { n?: number } | undefined)?.n ?? 0);
  };
  let totalGroups = 0;
  let groups: InventoryRows["groups"] = [];
  let assetGroups: NonNullable<InventoryRows["assetGroups"]> = [];
  if (config.includeGroups) {
    totalGroups = await count("SELECT ((SELECT count(*) FROM group_contracts) + (SELECT count(*) FROM asset_groups WHERE ready_at IS NOT NULL))::int AS n");
    const { rows } = await db.query(
      // Over the cap, the groups never read and then those whose entries lapse soonest come first.
      `SELECT gc.group_id::text AS group_id, gc.vault, gc.mandate, gc.authority, gc.founders,
              ARRAY(SELECT u.smart_account FROM memberships m JOIN users u ON u.id = m.user_id
                    WHERE m.group_id = gc.group_id AND u.smart_account IS NOT NULL) AS members,
              ARRAY(SELECT d.id::text FROM deposit_intents d
                    WHERE d.group_id = gc.group_id AND d.credit_tx IS NULL AND d.receiver IS NOT NULL) AS intents
       FROM group_contracts gc
       ORDER BY (SELECT min(e.live_until) FROM storage_upkeep_entries e WHERE e.contract = gc.vault) NULLS FIRST,
                gc.created_at, gc.group_id LIMIT $1`, [config.maxGroups]);
    groups = rows.map((raw) => {
      const r = raw as { group_id: string; vault: string; mandate: string; authority: string; founders?: string[]; members?: string[]; intents?: string[] };
      return { groupId: r.group_id, vault: r.vault, mandate: r.mandate, authority: r.authority,
        members: [...new Set([...(r.founders ?? []), ...(r.members ?? [])])], intentIds: r.intents ?? [] };
    });
    // Contracts not yet read back as created are left out: a missing one is no alarm while a group is being made.
    const coin = await db.query(
      `SELECT ag.group_id::text AS group_id, ag.vault, ag.mandate, ag.authority, ag.founders,
              ARRAY(SELECT u.smart_account FROM memberships m JOIN users u ON u.id = m.user_id
                    WHERE m.group_id = ag.group_id AND u.smart_account IS NOT NULL) AS members,
              (SELECT coalesce(json_agg(json_build_object('member', w.member, 'id', w.request_id)), '[]') FROM asset_withdrawals w
               WHERE w.vault = ag.vault AND w.state IN ('PREPARED','OPEN')) AS requests
       FROM asset_groups ag WHERE ag.ready_at IS NOT NULL
       ORDER BY (SELECT min(e.live_until) FROM storage_upkeep_entries e WHERE e.contract = ag.vault) NULLS FIRST,
                ag.created_at, ag.group_id LIMIT $1`, [config.maxGroups]);
    assetGroups = coin.rows.map((raw) => {
      const r = raw as { group_id: string; vault: string; mandate: string; authority: string; founders: string[]; members: string[]; requests: { member: string; id: string }[] };
      return { groupId: r.group_id, vault: r.vault, mandate: r.mandate, authority: r.authority,
        members: [...new Set([...r.founders, ...r.members])], requests: r.requests };
    });
  }
  let totalReceivers = 0;
  let receivers: InventoryRows["receivers"] = [];
  if (config.includeReceivers) {
    totalReceivers = await count("SELECT count(DISTINCT receiver)::int AS n FROM deposit_intents WHERE receiver IS NOT NULL");
    const { rows } = await db.query(
      `SELECT d.receiver, gc.asset
       FROM deposit_intents d JOIN group_contracts gc ON gc.group_id = d.group_id
       WHERE d.receiver IS NOT NULL
       GROUP BY d.receiver, gc.asset
       ORDER BY bool_or(d.credit_tx IS NULL) DESC, min(d.expires_at) DESC, d.receiver
       LIMIT $1`, [config.maxReceivers]);
    receivers = rows.map((raw) => {
      const r = raw as { receiver: string; asset: string };
      return { receiver: r.receiver, asset: r.asset };
    });
  }
  let totalAccounts = 0;
  let accounts: string[] = [];
  if (config.includeAccounts) {
    totalAccounts = await count("SELECT count(*)::int AS n FROM users WHERE smart_account IS NOT NULL");
    const { rows } = await db.query(
      "SELECT smart_account FROM users WHERE smart_account IS NOT NULL ORDER BY created_at, id LIMIT $1", [config.maxAccounts]);
    accounts = rows.map((raw) => (raw as { smart_account: string }).smart_account);
  }
  return { groups, assetGroups, totalGroups, receivers, totalReceivers, accounts, totalAccounts };
}

/**
 * Builds the list of entries to keep alive. Shared code is deduplicated by wasm hash; a receiver is included only
 * when its asset balance entry shows money (or an unreadable lifetime, which stops the run anyway).
 */
export async function readInventory(
  server: RpcPort, config: UpkeepConfig, rows: InventoryRows, beat: () => Promise<void> = async () => {},
): Promise<Inventory> {
  const problems: UpkeepProblem[] = [];
  const targets = new Map<string, Target>();
  const add = (t: Target, keepPriority = false): void => {
    const old = targets.get(t.id);
    if (!old) { targets.set(t.id, t); return; }
    if (keepPriority && old.priority !== undefined && t.priority !== undefined && t.priority < old.priority) {
      targets.set(t.id, { ...old, priority: t.priority });
    }
  };

  const requiredInstances = new Set<string>();
  for (const c of [...config.contracts, ...config.extraContracts]) {
    if (!StrKey.isValidContract(c.address)) {
      problems.push({ code: "INVALID_TARGET", detail: c.name });
      continue;
    }
    const t = instance(c.address, c.name, { required: true, priority: c.priority });
    add(t);
    requiredInstances.add(t.id);
  }

  for (const c of config.sharedCode) {
    add(code(Buffer.from(c.wasmHash, "hex"), c.label.replace(/ code$/, ""), { shared: true, required: true, priority: c.priority }));
  }

  for (const g of [...rows.groups, ...(rows.assetGroups ?? [])]) {
    for (const [address, role] of [[g.vault, "vault"], [g.mandate, "mandate"], [g.authority, "authority"]] as const) {
      if (!StrKey.isValidContract(address)) {
        problems.push({ code: "INVALID_TARGET", detail: `group ${g.groupId} ${role}` });
        continue;
      }
      const t = instance(address, `group ${g.groupId} ${role}`, { required: true, priority: role === "authority" ? 2 : 1 });
      add(t);
      requiredInstances.add(t.id);
    }
  }

  for (const address of rows.accounts) {
    if (!StrKey.isValidContract(address)) {
      problems.push({ code: "INVALID_TARGET", detail: `member account ${address}` });
      continue;
    }
    const t = instance(address, `member account ${address}`, { required: true, priority: 1 });
    add(t);
    requiredInstances.add(t.id);
  }

  interface ReceiverPair { readonly instance: Target; readonly cash: Target }
  const receiverPairs: ReceiverPair[] = [];
  const seenReceiver = new Set<string>();
  for (const r of rows.receivers) {
    if (!StrKey.isValidContract(r.receiver) || !StrKey.isValidContract(r.asset)) {
      problems.push({ code: "INVALID_TARGET", detail: `receiver ${r.receiver}` });
      continue;
    }
    const key = `${r.receiver}:${r.asset}`;
    if (seenReceiver.has(key)) continue;
    seenReceiver.add(key);
    const instanceTarget = instance(r.receiver, `receiver ${r.receiver}`, { required: false, priority: 1 });
    const cashTarget = balance(r.asset, r.receiver, `receiver ${r.receiver} balance`, { priority: 1 });
    receiverPairs.push({ instance: instanceTarget, cash: cashTarget });
    add(instanceTarget);
    add(cashTarget);
  }

  const seen = new Map<string, Observed>();
  let latestLedger = 0;
  const read = async (list: readonly Target[]): Promise<void> => {
    const fresh = [...new Map(list.filter((t) => !seen.has(t.id)).map((t) => [t.id, t])).values()];
    for (let i = 0; i < fresh.length; i += 200) {
      const { latestLedger: latest, entries } = await readEntries(server, fresh.slice(i, i + 200));
      latestLedger = Math.max(latestLedger, latest);
      for (const e of entries) seen.set(e.id, e);
    }
  };
  await read([...targets.values()]);

  const includedReceivers = new Set<string>();
  for (const pair of receiverPairs) {
    const inst = seen.get(pair.instance.id);
    const cash = seen.get(pair.cash.id);
    const amount = (valueOf(cash) as { amount?: bigint } | undefined)?.amount ?? 0n;
    const keep = amount > 0n || cash?.state === "unknown" || inst?.state === "unknown";
    if (!keep) continue;
    includedReceivers.add(pair.instance.id);
    if (inst?.state === "absent") problems.push({ code: "MISSING", detail: pair.instance.label });
    requiredInstances.add(pair.instance.id);
  }

  // The code entries of every included contract, each wasm hash once.
  const included = [...requiredInstances].flatMap((id) => {
    const obs = targets.has(id) ? seen.get(id) : undefined;
    return obs && (obs.state === "live" || obs.state === "archived") ? [{ ...obs, priority: targets.get(id)!.priority ?? 1 }] : [];
  });
  for (const t of await codeTargets(included, read, (x) => seen.get(x.id), (e) => ({ shared: true, required: true, priority: e.priority ?? 1 }))) add(t, true);
  for (const pair of receiverPairs) {
    if (!includedReceivers.has(pair.instance.id)) {
      targets.delete(pair.instance.id);
      targets.delete(pair.cash.id);
    }
  }
  await read([...targets.values()]);

  const observed: Observed[] = [];
  for (const t of targets.values()) {
    const obs = seen.get(t.id);
    if (!obs) {
      observed.push({ ...t, state: "absent", liveUntil: null, remaining: null, data: null, size: 0 });
      continue;
    }
    observed.push(obs);
    if (obs.state === "unknown") problems.push({ code: "UNKNOWN_LIFETIME", detail: obs.label });
    if (obs.state === "absent" && t.required) problems.push({ code: "MISSING", detail: obs.label });
  }

  if (config.includeMoney) await readMoney(server, config, rows, observed, problems, beat);

  const deferred = {
    groups: Math.max(0, rows.totalGroups - rows.groups.length - (rows.assetGroups?.length ?? 0)),
    receivers: Math.max(0, rows.totalReceivers - rows.receivers.length),
    accounts: Math.max(0, rows.totalAccounts - rows.accounts.length),
  };
  if (deferred.groups || deferred.receivers || deferred.accounts) {
    problems.push({ code: "TRUNCATED", detail: `groups ${deferred.groups}, receivers ${deferred.receivers}, accounts ${deferred.accounts}` });
  }
  return { entries: observed, latestLedger, problems, deferred };
}

/** Adds the entries that hold or release money. One group or account that cannot be read is named and skipped. */
async function readMoney(
  server: RpcPort, config: UpkeepConfig, rows: InventoryRows, observed: Observed[], problems: UpkeepProblem[], beat: () => Promise<void>,
): Promise<void> {
  const at = new Map(observed.map((e, i) => [e.id, i]));
  const add = async (name: string, prefix: string, read: () => Promise<MoneyEntries>): Promise<void> => {
    await beat();
    let found: MoneyEntries;
    try {
      found = await read();
    } catch (error) {
      problems.push({ code: "UNREADABLE_GROUP", detail: `${name}: ${describeErrors(error)}` });
      return;
    }
    for (const p of found.problems) {
      // A receiver is deployed only once money reaches it; the funded ones are read above.
      if (p.detail.startsWith("receiver ")) continue;
      const code = p.code === "SHORT_BALANCE" ? "UNACCOUNTED" : p.code;
      problems.push({ code, detail: `${name}: ${p.detail}` });
    }
    for (const e of found.entries) {
      const i = at.get(e.id);
      if (i === undefined) {
        at.set(e.id, observed.length);
        observed.push({ ...e, label: `${prefix}${e.label}` });
      } else if ((e.priority ?? 9) < (observed[i]!.priority ?? 9)) {
        observed[i] = { ...observed[i]!, priority: e.priority! };
      }
    }
  };

  const accounts = new Set(rows.accounts.filter((a) => StrKey.isValidContract(a)));
  for (const g of rows.groups) {
    if (!StrKey.isValidContract(g.vault)) continue;
    for (const m of g.members ?? []) if (StrKey.isValidContract(m)) accounts.add(m);
    await add(`group ${g.groupId}`, `group ${g.groupId} `, () =>
      usdcVaultEntries(server, g.vault, { members: g.members ?? [], intentIds: g.intentIds ?? [] }));
  }
  for (const g of rows.assetGroups ?? []) {
    if (!StrKey.isValidContract(g.vault)) continue;
    for (const m of g.members) if (StrKey.isValidContract(m)) accounts.add(m);
    await add(`group ${g.groupId}`, `group ${g.groupId} `, () =>
      assetVaultEntries(server, g.vault, { members: g.members, requests: g.requests }));
  }
  for (const vault of config.assetVaults) {
    await add(`asset vault ${vault}`, `asset vault ${vault} `, () => assetVaultEntries(server, vault));
  }
  for (const account of accounts) {
    await add(`account ${account}`, "", () => accountEntries(server, account, [config.usdcSac, config.nativeSac, config.eurcSac]));
  }
}

class LockLost extends Error {
  constructor() { super("the lease ended while reading"); }
}

/**
 * Entries in order of urgency level, packed into as few transactions as that order allows: halving a batch then
 * always keeps the more urgent half. Entries whose last send failed are planned last and on their own, so one that
 * cannot be sent never holds up the rest.
 */
export function planByUrgency(entries: readonly Observed[], failed: ReadonlySet<string>, options: PlanOptions): Plan {
  const level = (e: Observed) => (failed.has(e.id) ? FAILED_LEVEL : e.priority ?? 9);
  const batches: Batch[] = [];
  const oversize: Plan["oversize"][number][] = [];
  for (const l of [...new Set(entries.map(level))].sort((a, b) => a - b)) {
    const plan = buildPlan(entries.filter((e) => level(e) === l), options);
    oversize.push(...plan.oversize);
    for (const batch of plan.batches) {
      const last = batches.at(-1);
      const joined = last && last.kind === batch.kind && l !== FAILED_LEVEL ? [...last.entries, ...batch.entries] : null;
      if (joined && buildPlan(joined, options).batches.length === 1) batches[batches.length - 1] = { ...batch, entries: joined };
      else batches.push(batch);
    }
  }
  return { batches, oversize };
}

const FAILED_LEVEL = 100;

interface Fitted {
  readonly selected: readonly { readonly batch: Batch; readonly tx: UnsignedTransaction }[];
  readonly broken: readonly { readonly label: string; readonly error: string }[];
  readonly deferred: readonly string[];
  readonly overBudget: boolean;
}

/** More refused entries than this and the node, not the entries, is at fault. */
const MAX_BROKEN = 20;

/**
 * Builds in order of urgency while the fees fit. A batch that does not fit, or that the node refuses to simulate, is
 * halved until the part that fits, or the one bad entry, is found. A single entry too dear for what is left is extended
 * by less: the largest shared code costs more than a day's ceiling to fill at once, and must not block the queue.
 */
async function fit(server: RpcPort, batches: readonly Batch[], config: UpkeepConfig, budget: bigint): Promise<Fitted> {
  let sequence = (await server.getAccount(config.source)).sequenceNumber();
  const queue = [...batches];
  const selected: { batch: Batch; tx: UnsignedTransaction }[] = [];
  const broken: { label: string; error: string }[] = [];
  let room = budget;
  let overBudget = false;
  const halves = (b: Batch): Batch[] => {
    const at = Math.ceil(b.entries.length / 2);
    return [{ ...b, entries: b.entries.slice(0, at) }, { ...b, entries: b.entries.slice(at) }];
  };
  const build = async (batch: Batch): Promise<UnsignedTransaction> => {
    const port = { ...server, getAccount: async (id: string) => new Account(id, sequence), simulateTransaction: server.simulateTransaction.bind(server) };
    const [tx] = await buildTransactions(port, { batches: [batch], oversize: [] },
      { source: config.source, networkPassphrase: TESTNET_PASSPHRASE });
    return tx!;
  };
  const take = (batch: Batch, tx: UnsignedTransaction): void => {
    selected.push({ batch, tx });
    room -= tx.feeStroops!;
    sequence = (BigInt(sequence) + 1n).toString();
  };
  while (queue.length && selected.length < config.maxTransactionsPerRun && broken.length < MAX_BROKEN) {
    const batch = queue.shift()!;
    const tx = await build(batch);
    const tooDear = tx.xdr !== null && tx.feeStroops! > room;
    if ((tx.xdr === null || tooDear) && batch.entries.length > 1) {
      queue.unshift(...halves(batch));
    } else if (tx.xdr === null) {
      broken.push({ label: batch.entries[0]!.label, error: tx.error ?? "simulation failed" });
    } else if (tooDear) {
      overBudget = true;
      const left = batch.entries[0]!.remaining;
      for (let gain = batch.kind === "extend" ? Math.floor((batch.extendTo! - left!) / 2) : 0; gain >= DAY_LEDGERS; gain = Math.floor(gain / 2)) {
        const shorter = { ...batch, extendTo: left! + gain };
        const less = await build(shorter);
        if (less.xdr !== null && less.feeStroops! <= room) {
          take(shorter, less);
          break;
        }
      }
      // Strict order: nothing less urgent is bought with what this entry could not use.
      if (selected.at(-1)?.batch.entries[0] !== batch.entries[0]) queue.unshift(batch);
      break;
    } else take(batch, tx);
  }
  return { selected, broken, deferred: queue.flatMap((b) => b.entries.map((e) => e.label)), overBudget };
}

function spendBoundaries(now: Date): { dayStart: Date; monthStart: Date } {
  return {
    dayStart: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())),
    monthStart: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
  };
}

/** Same expiry rule as the existing maintenance command: old enough that inclusion is impossible. */
function pendingExpired(found: rpc.Api.GetTransactionResponse, maxTime: number): boolean {
  if (found.status !== "NOT_FOUND") return false;
  const latest = Number((found as unknown as { latestLedgerCloseTime?: number | string }).latestLedgerCloseTime ?? 0);
  const oldest = Number((found as unknown as { oldestLedgerCloseTime?: number | string }).oldestLedgerCloseTime ?? 0);
  return latest > maxTime && oldest <= maxTime - 600;
}

/** The time limit passed and the node's history no longer reaches back far enough to say whether it was applied. */
function outcomeLost(found: rpc.Api.GetTransactionResponse, maxTime: number): boolean {
  const latest = Number((found as unknown as { latestLedgerCloseTime?: number | string }).latestLedgerCloseTime ?? 0);
  return found.status === "NOT_FOUND" && latest > maxTime;
}

/** Runs under the caller's lock only. `runUpkeep` and the scheduled runner acquire the lock. */
async function runLocked(config: UpkeepConfig, deps: UpkeepDeps, owner: string): Promise<UpkeepResult> {
  const now = deps.now ?? (() => new Date());
  const startedAt = now();
  const alarms = new Set<Alarm>();
  let detail: string | null = null;
  let stop = false;
  const addAlarm = (alarm: Alarm, text: string): void => {
    alarms.add(alarm);
    if (!detail) detail = `${alarm}: ${text}`;
    deps.log?.(`${alarm}: ${text}`);
  };
  const stopWith = (alarm: Alarm, text: string): void => {
    addAlarm(alarm, text);
    stop = true;
  };

  let runId: string | null = null;
  try {
    runId = await deps.store.startRun(config.source, startedAt);
  } catch (error) {
    return emptyResult("ALARM", "DATABASE_UNREADABLE", describeErrors(error));
  }

  const finish = async (final: UpkeepResult): Promise<UpkeepResult> => {
    try {
      await deps.store.finishRun(runId!, {
        status: final.status, alarm: final.alarms[0] ?? null, detail: final.detail, latestLedger: final.latestLedger,
        plannedStroops: final.plannedStroops, spentStroops: final.spentStroops, transactions: final.sent.length, finishedAt: now(),
      });
    } catch {
      // The lock expires; a persistent store failure is reported by the next run.
    }
    return final;
  };

  let result: UpkeepResult = emptyResult("DRY_RUN");
  const complete = async (): Promise<UpkeepResult> => {
    const status: UpkeepResult["status"] = stop || alarms.size > 0 ? "ALARM" : config.send ? "OK" : "DRY_RUN";
    result = { ...result, status, alarms: [...alarms], detail };
    return finish(result);
  };

  let server = deps.server;
  if (!server) {
    try {
      const client = createChainClient({ rpcUrl: config.rpcUrl, passphrase: config.networkPassphrase });
      server = await client.rpc();
    } catch (error) {
      if (error instanceof Refusal && error.code === "NETWORK_MISMATCH") stopWith("NETWORK_MISMATCH", describeErrors(error));
      else if (error instanceof Refusal && error.code === "RPC_NOT_HTTPS") stopWith("CONFIG_INVALID", describeErrors(error));
      else stopWith("NODE_UNREADABLE", describeErrors(error));
    }
  }

  // 1. Reconcile any send a previous run left pending by its hash before reading or sending anything new.
  let pending: PendingSend[] = [];
  if (server && !stop) {
    try {
      pending = await deps.store.pendingSends();
    } catch (error) {
      stopWith("DATABASE_UNREADABLE", describeErrors(error));
    }
  }
  if (server && !stop) {
    for (const send of pending) {
      let found: rpc.Api.GetTransactionResponse;
      try {
        found = await server.getTransaction(send.txHash);
      } catch (error) {
        stopWith("NODE_UNREADABLE", describeErrors(error));
        break;
      }
      let state: SendState;
      if (found.status === "SUCCESS" || found.status === "FAILED") state = found.status === "SUCCESS" ? "CONFIRMED" : "FAILED";
      else if (pendingExpired(found, send.maxTime)) state = "EXPIRED";
      else if (outcomeLost(found, send.maxTime)) state = "UNKNOWN_OUTCOME";
      else {
        stopWith("PENDING_UNKNOWN", `${send.txHash} is not settled; nothing new is sent until it is`);
        break;
      }
      try {
        await deps.store.finishSend(send.txHash, state, now());
        if (state === "CONFIRMED") await deps.store.markExtended(send.keyIds, send.txHash, now());
      } catch (error) {
        stopWith("DATABASE_UNREADABLE", describeErrors(error));
        break;
      }
      deps.log?.(`previous ${send.kind} ${send.txHash}: ${state}`);
      // A failure delays only its own entries: they are planned last for a day.
      if (state === "FAILED") addAlarm("TRANSACTION_FAILED", `${send.txHash} failed on chain`);
      if (state === "UNKNOWN_OUTCOME") {
        addAlarm("OUTCOME_UNKNOWN", `${send.txHash}: outcome not known; its ${send.stroops} stroops are counted as spent`);
      }
      if (state === "EXPIRED") {
        stopWith("TRANSACTION_EXPIRED", `${send.txHash} expired; nothing new is sent this run`);
        break;
      }
    }
  }

  // The lease is renewed while a long inventory is read.
  const beat = async (): Promise<void> => {
    if (!(await deps.store.renewLock(owner, config.lockSeconds, now()))) throw new LockLost();
  };

  // 2. Discover every contract, shared code entry, funded receiver and money entry, then read all lifetimes.
  let inventory: Inventory | null = null;
  if (server && !stop) {
    let rows: InventoryRows | null = deps.inventoryRows ?? null;
    if (!rows) {
      try {
        if (!deps.db) throw new Error("no database");
        rows = await loadInventoryRows(deps.db, config);
      } catch (error) {
        stopWith("DATABASE_UNREADABLE", describeErrors(error));
      }
    }
    if (rows && !stop) {
      try {
        inventory = await readInventory(server, config, rows, beat);
      } catch (error) {
        stopWith(error instanceof LockLost ? "LOCK_LOST" : "NODE_UNREADABLE", describeErrors(error));
      }
    }
  }

  if (inventory && !stop) {
    result = {
      ...result, latestLedger: inventory.latestLedger, deferred: inventory.deferred,
      entries: inventory.entries.map((e) => ({
        label: e.label, state: e.state, liveUntil: e.liveUntil, remaining: e.remaining, role: e.role,
        shared: e.shared, priority: e.priority,
      })),
    };
    try {
      await deps.store.recordEntries(inventory.entries, inventory.latestLedger, now());
    } catch (error) {
      stopWith("DATABASE_UNREADABLE", describeErrors(error));
    }
    // One bad entry is left out of the plan and named; everything else is still maintained.
    for (const p of inventory.problems) {
      if (p.code === "MISSING") addAlarm("MISSING_ENTRY", p.detail);
      else if (p.code === "UNKNOWN_LIFETIME") addAlarm("UNKNOWN_LIFETIME", p.detail);
      else if (p.code === "INVALID_TARGET") addAlarm("CONFIG_INVALID", p.detail);
      else if (p.code === "UNREADABLE_GROUP") addAlarm("MONEY_UNREADABLE", p.detail);
      else if (p.code === "UNACCOUNTED") addAlarm("UNACCOUNTED", p.detail);
      else addAlarm("INVENTORY_LIMITED", p.detail);
    }
    const lapsed = inventory.entries.filter((e) => e.state === "archived");
    if (lapsed.length) {
      addAlarm("ENTRIES_LAPSED", `${lapsed.length} entries have lapsed and are restored first, e.g. ${lapsed[0]!.label}`);
    }
  }

  // 3. The source account must be readable and funded, even in a dry run.
  let available = 0n;
  if (server && !stop) {
    try {
      // A classic account's XLM balance is its account ledger entry, not a SAC balance entry.
      const key = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(config.source).xdrAccountId() }));
      const answer = await server.getLedgerEntries(key);
      const entry = answer.entries[0];
      if (!entry || entry.val.type !== "account") stopWith("ACCOUNT_EMPTY", "source account does not exist");
      else {
        const raw = (entry.val.account as unknown as { balance?: bigint | string }).balance ?? 0n;
        available = BigInt(String(raw));
        if (available === 0n) stopWith("ACCOUNT_EMPTY", "source account has no XLM");
      }
    } catch (error) {
      stopWith("NODE_UNREADABLE", describeErrors(error));
    }
  }

  let limits: Limits | null = null;
  if (server && !stop && inventory) {
    try {
      limits = deps.limits ?? await readLimits(server);
    } catch (error) {
      stopWith("NODE_UNREADABLE", describeErrors(error));
    }
  }

  // 4. Plan: whatever an exit needs first, restores before extensions, soonest lapse first.
  let plan: Plan | null = null;
  if (server && limits && inventory && !stop) {
    if (limits.ledgerMs !== undefined) result = { ...result, ledgerMs: limits.ledgerMs };
    let failed = new Set<string>();
    try {
      failed = new Set(await deps.store.failedKeys(new Date(now().getTime() - 86_400_000)));
    } catch (error) {
      stopWith("DATABASE_UNREADABLE", describeErrors(error));
    }
    plan = planByUrgency(inventory.entries, failed, {
      limits, warnBelow: config.extendBelowDays * ledgersPerDay(limits.ledgerMs),
      extendTo: Math.min(config.extendToDays * ledgersPerDay(limits.ledgerMs), limits.maxExtendTo), extendShared: true,
    });
    if (plan.oversize.length) addAlarm("OVERSIZE", plan.oversize.map((e) => e.label).join(", "));
  }

  if (!server || !plan || stop) return complete();
  result = { ...result, planned: plan.batches.map((b) => ({ kind: b.kind, labels: b.entries.map((e) => e.label) })) };
  if (plan.batches.length === 0) {
    deps.log?.(`nothing to extend: every entry has at least ${config.extendBelowDays} days`);
    return complete();
  }

  const { dayStart, monthStart } = spendBoundaries(now());
  let spentToday = 0n;
  let spentMonth = 0n;
  try {
    spentToday = await deps.store.spendSince(dayStart);
    spentMonth = await deps.store.spendSince(monthStart);
  } catch (error) {
    stopWith("DATABASE_UNREADABLE", describeErrors(error));
    return complete();
  }
  const rooms: readonly (readonly [Alarm, bigint, string])[] = [
    ["CEILING_DAILY", config.dailyCeilingStroops - spentToday, `daily ceiling ${config.dailyCeilingStroops}, spent ${spentToday}`],
    ["CEILING_MONTHLY", config.monthlyCeilingStroops - spentMonth, `monthly ceiling ${config.monthlyCeilingStroops}, spent ${spentMonth}`],
    ["ACCOUNT_EMPTY", available - config.minReserveStroops, `balance ${available}, reserve ${config.minReserveStroops}`],
  ];
  const tightest = rooms.reduce((a, b) => (b[1] < a[1] ? b : a));

  let fitted: Fitted;
  try {
    fitted = await fit(server, plan.batches, config, tightest[1]);
  } catch (error) {
    stopWith("NODE_UNREADABLE", describeErrors(error));
    return complete();
  }
  const labelsOf = (b: Batch) => b.entries.map((e) => e.label);
  if (fitted.broken.length) {
    addAlarm("SIMULATION_FAILED", fitted.broken.map((b) => `${b.label}: ${b.error}`).join("; ").slice(0, 500));
  }
  if (fitted.overBudget) {
    addAlarm(tightest[0], `${tightest[2]}: ${fitted.deferred.length} entries deferred, the most urgent are done first`);
  } else if (fitted.deferred.length) {
    addAlarm("TRANSACTION_LIMIT", `${config.maxTransactionsPerRun} transactions per run: ${fitted.deferred.length} entries deferred`);
  }
  const plannedStroops = fitted.selected.reduce((sum, x) => sum + x.tx.feeStroops!, 0n);
  result = {
    ...result, plannedStroops, deferredEntries: fitted.deferred,
    built: fitted.selected.map(({ tx }) => ({ kind: tx.kind, labels: tx.labels, feeStroops: tx.feeStroops, error: tx.error, unsignedXdr: tx.xdr })),
  };
  for (const { tx } of fitted.selected) {
    deps.log?.(`${tx.kind} ${tx.labels.length} entries (${tx.labels.slice(0, 3).join(", ")}${tx.labels.length > 3 ? "…" : ""}): bid ${tx.feeStroops} stroops`);
  }
  deps.log?.(`total bid ${plannedStroops} stroops; source balance ${available} stroops`);
  if (!config.send) {
    deps.log?.("dry run: nothing was signed or sent");
    return complete();
  }
  if (fitted.selected.length === 0) return complete();

  let signer: Keypair | null = null;
  try {
    signer = typeof deps.signer === "function" ? deps.signer() : (deps.signer ?? null);
  } catch {
    signer = null;
  }
  if (!signer) stopWith("SECRET_INVALID", "sending needs a key");
  else if (signer.publicKey() !== config.source) stopWith("SIGNER_MISMATCH", "key does not match STORAGE_UPKEEP_SOURCE");
  else if (!deps.transport) stopWith("CONFIG_INVALID", "sending needs a transport");
  if (stop || !signer || !deps.transport) return complete();

  let spent = 0n;
  const sent: string[] = [];
  for (const { tx: built, batch } of fitted.selected) {
    try {
      if (!(await deps.store.renewLock(owner, config.lockSeconds, now()))) {
        stopWith("LOCK_LOST", "lease ended before send");
        break;
      }
    } catch (error) {
      stopWith("DATABASE_UNREADABLE", describeErrors(error));
      break;
    }
    const tx = TransactionBuilder.fromXdr(built.xdr!, TESTNET_PASSPHRASE) as Transaction;
    tx.sign(signer);
    const hash = Buffer.from(tx.hash()).toString("hex");
    const maxTime = Number(tx.timeBounds!.maxTime);
    const keyIds = batch.entries.map((e) => e.id);
    try {
      await deps.store.startSend({
        txHash: hash, source: config.source, kind: batch.kind, labels: labelsOf(batch),
        keyIds, xdr: tx.toXdr(), stroops: built.feeStroops!, maxTime,
      }, now());
    } catch (error) {
      stopWith("DATABASE_UNREADABLE", describeErrors(error));
      break;
    }
    let answer: rpc.Api.SendTransactionResponse;
    try {
      answer = await deps.transport.send(server, tx);
    } catch (error) {
      stopWith("PENDING_UNKNOWN", `${hash} send failed: ${describeErrors(error)}`);
      break;
    }
    if (answer.status === "ERROR") {
      stopWith("SEND_REJECTED", `${hash} rejected; reconcile the recorded hash before sending again`);
      break;
    }
    let final: SendState | null = null;
    let last: rpc.Api.GetTransactionResponse | null = null;
    for (let attempt = 0; attempt < config.confirmAttempts; attempt++) {
      await (deps.wait ?? (() => new Promise<void>((done) => setTimeout(done, POLL_WAIT_MS))))();
      try {
        last = await server.getTransaction(hash);
      } catch (error) {
        stopWith("NODE_UNREADABLE", describeErrors(error));
        break;
      }
      if (last.status === "SUCCESS") { final = "CONFIRMED"; break; }
      if (last.status === "FAILED") { final = "FAILED"; break; }
    }
    if (stop) break;
    if (final === null && last && pendingExpired(last, maxTime)) final = "EXPIRED";
    if (final === null) {
      stopWith("PENDING_UNKNOWN", `${hash} is not settled; nothing new is sent until it is looked up`);
      break;
    }
    try {
      await deps.store.finishSend(hash, final, now());
      if (final === "CONFIRMED") await deps.store.markExtended(keyIds, hash, now());
    } catch (error) {
      stopWith("DATABASE_UNREADABLE", describeErrors(error));
      break;
    }
    if (final === "EXPIRED") {
      stopWith("TRANSACTION_EXPIRED", `${hash} expired without inclusion`);
      break;
    }
    spent += built.feeStroops!;
    if (final === "FAILED") {
      stopWith("TRANSACTION_FAILED", `${hash} failed on chain`);
      break;
    }
    sent.push(hash);
    deps.log?.(`${batch.kind} confirmed: ${hash}`);
  }
  result = { ...result, sent, spentStroops: spent };
  return complete();
}

export async function runUpkeep(config: UpkeepConfig, deps: UpkeepDeps): Promise<UpkeepResult> {
  if (!config.enabled) return emptyResult("OFF");
  const invalid = validateConfig(config);
  if (invalid) return emptyResult("ALARM", invalid as Alarm, "configuration refused");
  const now = deps.now ?? (() => new Date());
  const owner = randomUUID();
  let acquired: boolean;
  try {
    acquired = await deps.store.acquireLock(owner, config.lockSeconds, now());
  } catch (error) {
    return emptyResult("ALARM", "DATABASE_UNREADABLE", describeErrors(error));
  }
  if (!acquired) return emptyResult("SKIPPED");
  try {
    return await runLocked(config, deps, owner);
  } finally {
    try { await deps.store.releaseLock(owner); } catch { /* the lease expires on its own */ }
  }
}

export interface RunnerOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly overrides?: Partial<UpkeepConfig>;
  readonly log?: (line: string) => void;
  readonly now?: () => Date;
  readonly inventoryRows?: (db: UpkeepDb | null, config: UpkeepConfig) => Promise<InventoryRows>;
  readonly server?: RpcPort;
  readonly limits?: Limits;
  readonly store?: UpkeepStore;
  readonly signer?: Keypair | (() => Keypair);
  readonly transport?: UpkeepTransport;
  readonly wait?: () => Promise<void>;
}

export interface UpkeepRunner {
  /** Honours enabled, the interval and the lock. Safe to call from two workers every few seconds. */
  step(): Promise<UpkeepResult>;
  /** Runs a pass now (still honours enabled and the lock, ignores the interval). Used by the hand-run command. */
  runNow(): Promise<UpkeepResult>;
}

export function createUpkeepRunner(db: UpkeepDb | null, options: RunnerOptions = {}): UpkeepRunner {
  const store = options.store ?? (db ? createPostgresUpkeepStore(db) : createMemoryUpkeepStore());
  const now = options.now ?? (() => new Date());
  const env = options.env ?? process.env;
  const loadConfig = (): UpkeepConfig => {
    const fromEnv = configFromEnv(env);
    const base = options.overrides ? { ...fromEnv, ...options.overrides } : fromEnv;
    if (options.overrides?.forbiddenSources) {
      return { ...base, forbiddenSources: [...new Set([...fromEnv.forbiddenSources, ...options.overrides.forbiddenSources])] };
    }
    return base;
  };
  const signerOf = (config: UpkeepConfig): Keypair | (() => Keypair) | null => {
    if (options.signer) return options.signer;
    if (!config.send) return null;
    const text = env.STORAGE_UPKEEP_SECRET_KEY;
    if (!text) return null;
    try { return Keypair.fromSecret(text); } catch { return null; }
  };
  const depsOf = async (config: UpkeepConfig): Promise<UpkeepDeps> => {
    const signer = signerOf(config);
    const rows = options.inventoryRows ? await options.inventoryRows(db, config) : null;
    return {
      store, db, now,
      ...(options.server ? { server: options.server } : {}),
      ...(options.limits ? { limits: options.limits } : {}),
      ...(signer ? { signer } : {}),
      ...(options.transport ? { transport: options.transport } : {}),
      ...(options.wait ? { wait: options.wait } : {}),
      ...(options.log ? { log: options.log } : {}),
      ...(rows ? { inventoryRows: rows } : {}),
    };
  };
  const prepare = (): { config: UpkeepConfig } | { failed: UpkeepResult } => {
    let config: UpkeepConfig;
    try { config = loadConfig(); } catch (error) { return { failed: emptyResult("ALARM", "CONFIG_INVALID", describeErrors(error)) }; }
    if (!config.enabled) return { failed: emptyResult("OFF") };
    const invalid = validateConfig(config);
    if (invalid) return { failed: emptyResult("ALARM", invalid as Alarm, "configuration refused") };
    return { config };
  };
  const step = async (): Promise<UpkeepResult> => {
    const prepared = prepare();
    if ("failed" in prepared) return prepared.failed;
    const { config } = prepared;
    const owner = randomUUID();
    let acquired: boolean;
    try {
      acquired = await store.acquireLock(owner, config.lockSeconds, now());
    } catch (error) {
      return emptyResult("ALARM", "DATABASE_UNREADABLE", describeErrors(error));
    }
    if (!acquired) return emptyResult("SKIPPED");
    try {
      let last: { startedAt: Date; status: string; alarm: string | null } | null;
      try { last = await store.lastRun(); } catch (error) {
        return emptyResult("ALARM", "DATABASE_UNREADABLE", describeErrors(error));
      }
      if (last) {
        const ageMs = now().getTime() - last.startedAt.getTime();
        const intervalMs = last.status === "RUNNING"
          ? (config.lockSeconds + 60) * 1000
          : last.alarm !== null ? config.retryMinutes * 60_000 : config.minIntervalHours * 3_600_000;
        if (ageMs < intervalMs) return emptyResult("SKIPPED");
      }
      const deps = await depsOf(config);
      return await runLocked(config, deps, owner);
    } finally {
      try { await store.releaseLock(owner); } catch { /* the lease expires on its own */ }
    }
  };
  const runNow = async (): Promise<UpkeepResult> => {
    const prepared = prepare();
    if ("failed" in prepared) return prepared.failed;
    const deps = await depsOf(prepared.config);
    return runUpkeep(prepared.config, deps);
  };
  return { step, runNow };
}

/** Read-only quote: what extending the selected entries by N days would bid now. */
export async function quoteUpkeep(
  server: RpcPort, config: UpkeepConfig, rows: InventoryRows, days: number,
  deps: { readonly limits?: Limits } = {},
): Promise<{ entries: readonly { label: string; remaining: number | null; liveUntil: number | null; state: string }[];
  quotes: readonly { days: number; extendTo: number | null; stroops: bigint | null; error: string | null }[] }> {
  const inventory = await readInventory(server, config, rows);
  if (inventory.problems.some((p) => p.code !== "TRUNCATED")) {
    throw new Error(`inventory: ${inventory.problems.map((p) => `${p.code} ${p.detail}`).join("; ")}`);
  }
  const limits = deps.limits ?? await readLimits(server);
  const out: { days: number; extendTo: number | null; stroops: bigint | null; error: string | null }[] = [];
  const add = days * ledgersPerDay(limits.ledgerMs);
  const eligible = inventory.entries.filter((e) => e.remaining !== null && e.remaining >= 0 && e.remaining + add <= limits.maxExtendTo);
  const base = eligible.length ? Math.max(...eligible.map((e) => e.remaining!)) : null;
  const extendTo = base === null ? null : base + add;
  if (extendTo === null) {
    out.push({ days, extendTo: null, stroops: null, error: "over the network's longest lifetime" });
  } else {
    const plan = buildPlan(inventory.entries, { limits, warnBelow: extendTo, extendTo, extendShared: true });
    if (plan.oversize.length) throw new Error(`oversize: ${plan.oversize.map((e) => e.label).join(", ")}`);
    const built = await buildTransactions(server, plan, { source: config.source, networkPassphrase: TESTNET_PASSPHRASE });
    const failed = built.find((t) => t.xdr === null);
    if (failed) out.push({ days, extendTo, stroops: null, error: failed.error });
    else out.push({ days, extendTo, stroops: built.reduce((s, t) => s + (t.feeStroops ?? 0n), 0n), error: null });
  }
  return {
    entries: inventory.entries.map((e) => ({ label: e.label, remaining: e.remaining, liveUntil: e.liveUntil, state: e.state })),
    quotes: out,
  };
}

export function contractRef(name: string, address: string, priority = 4): ContractRef {
  return { name, address, priority };
}
