/**
 * Whether a smart account is controlled by the member's own passkeys and nothing else. The ledger entries are read
 * directly: the account's code, the verifier's, and every context rule and signer the account can hold. A rule that
 * names anything but one of the member's passkeys through the pinned verifier, any policy, expiry or narrower context,
 * state that other code wrote, or an entry that is missing or archived means the account is not verified.
 *
 * A result is true at the ledger it names. `requireVerified` reads again every time, and refuses an answer from a ledger
 * older than the last one recorded. A money route calls it when it prepares a transaction and again just before it sends
 * one. An exit, pause, revocation or passkey removal never calls it. The stored row records the last check; `show` hands
 * it back for a short while, for display only.
 *
 * Limit: ledger entries cannot be listed, only asked for by key. A rule written under an ID the account never counted,
 * by other code installed with a passkey's approval and then replaced by the pinned code again, would not be seen.
 * An account whose rule IDs have passed 150 is refused (RULE_COUNT), though it may be the member's alone.
 */
import { createHash, randomUUID } from "node:crypto";
import { Address, Contract, scValToNative, xdr } from "@stellar/stellar-sdk";
import type { ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal, STELLAR_TESTNET_EPOCH } from "@sync-stellar/domain";
import type { Pool } from "@sync-stellar/ledger";
import { keyData, sym, u32 } from "./rules.ts";
import { listCredentials, type Credential } from "./service.ts";

export type BindingFailure =
  | "ARCHIVED" | "UNREADABLE" | "CODE_CHANGED" | "VERIFIER_CHANGED" | "UNKNOWN_STATE" | "RULE_COUNT" | "CONTEXT_TYPE" | "POLICY" | "EXPIRY"
  | "SIGNER_COUNT" | "SIGNER_KIND" | "VERIFIER_UNKNOWN" | "KEY_UNKNOWN" | "KEY_REMOVED" | "KEY_DUPLICATE" | "NO_PASSKEY";

export type Inspection =
  | { readonly verified: true; readonly ledger: number; readonly proofHash: string; readonly rules: readonly { ruleId: number; credentialId: string }[] }
  | { readonly verified: false; readonly ledger: number; readonly reason: BindingFailure };

export interface AccountPins { readonly accountWasmHash: string; readonly webauthnVerifier: string; readonly verifierWasmHash: string }

/** Owner and recovery, and for the length of a rotation the replacement as well. */
const MAX_RULES = 3;
/** Rule IDs are never reused, so this bounds how often an account's passkeys can have changed. */
const MAX_RULE_ID = 150;
/** How long a listing may show the last check instead of reading again. */
const SHOWN_SECONDS = 30;
/** Everything the pinned account code keeps in its instance. */
const INSTANCE_KEYS = new Set(["NextId", "Count", "NextSignerId", "NextPolicyId"]);

class Failed extends Error {
  readonly reason: BindingFailure;
  constructor(reason: BindingFailure) {
    super(reason);
    this.reason = reason;
  }
}
const fail = (reason: BindingFailure): never => { throw new Failed(reason); };

const dataKey = (contract: string, name: string, id: number) => xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
  contract: new Address(contract).toScAddress(), key: xdr.ScVal.scvVec([sym(name), u32(id)]), durability: xdr.ContractDataDurability.persistent,
}));
const codeKey = (hash: string) => xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(hash, "hex") }));

interface Snapshot { ledger: number; get(key: xdr.LedgerKey): xdr.LedgerEntryData | undefined }

/** One request, so every entry in it is of one ledger. An entry past its life is as good as absent, and says so. */
async function snapshot(client: ChainClient, keys: xdr.LedgerKey[]): Promise<Snapshot> {
  const server = await client.rpc();
  const response = await server.getLedgerEntries(...keys).catch(() => { throw new Refusal("READ_UNAVAILABLE"); });
  const found = new Map(response.entries.map((e) => [e.key.toXdr("base64"), e]));
  return {
    ledger: response.latestLedger,
    get(key) {
      const entry = found.get(key.toXdr("base64"));
      if (!entry) return undefined;
      if (entry.liveUntilLedgerSeq === undefined || entry.liveUntilLedgerSeq < response.latestLedger) fail("ARCHIVED");
      return entry.val;
    },
  };
}

function instanceOf(entry: xdr.LedgerEntryData | undefined) {
  const value = entry?.type === "contractData" ? entry.contractData.val : undefined;
  if (value?.type !== "scvContractInstance") return fail("ARCHIVED");
  const { executable, storage } = value.instance;
  if (executable.type !== "contractExecutableWasm") return fail("CODE_CHANGED");
  return { wasmHash: Buffer.from(executable.wasmHash.toXdr()).toString("hex"), storage: storage ?? [] };
}

/** The pinned account code's counters. Any other key was written by other code. */
function countersOf(storage: xdr.ScMapEntry[]): { nextId: number; count: number } {
  const values = new Map<string, unknown>();
  for (const e of storage) {
    const key = scValToNative(e.key) as unknown;
    if (!Array.isArray(key) || key.length !== 1 || !INSTANCE_KEYS.has(String(key[0]))) fail("UNKNOWN_STATE");
    values.set(String((key as unknown[])[0]), scValToNative(e.val));
  }
  const nextId = values.get("NextId");
  const count = values.get("Count");
  if (typeof nextId !== "number" || typeof count !== "number") return fail("UNREADABLE");
  if (count < 1 || count > MAX_RULES || nextId < count || nextId > MAX_RULE_ID) return fail("RULE_COUNT");
  return { nextId, count };
}

function record(entry: xdr.LedgerEntryData): Record<string, unknown> {
  const value = entry.type === "contractData" ? (scValToNative(entry.contractData.val) as unknown) : null;
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : fail("UNREADABLE");
}

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : fail("UNREADABLE"));

/** The signer ID of a rule that is exactly what this application writes, apart from who signs. */
function signerIdOf(rule: Record<string, unknown>): number {
  const type = list(rule.context_type);
  if (type.length !== 1 || type[0] !== "Default") fail("CONTEXT_TYPE");
  if (list(rule.policy_ids).length !== 0) fail("POLICY");
  if (rule.valid_until !== null && rule.valid_until !== undefined) fail("EXPIRY");
  const ids = list(rule.signer_ids);
  if (ids.length !== 1 || typeof ids[0] !== "number") return fail("SIGNER_COUNT");
  return ids[0];
}

/**
 * `passkeys` are the member's registrations. A rule may name one that works, or one a working passkey approved whose
 * rule was added but not yet recorded; never one that was removed or merely registered. An RPC failure throws: not
 * having read the account says nothing about it.
 */
export async function inspectAccount(
  client: ChainClient, account: string, pins: AccountPins, passkeys: readonly Credential[], minLedger = 0,
): Promise<Inspection> {
  let ledger = 0;
  const read = async (keys: xdr.LedgerKey[]) => {
    const s = await snapshot(client, keys);
    // A node can answer from behind a ledger another answer named.
    if (s.ledger < Math.max(ledger, minLedger)) throw new Refusal("READ_BEHIND", { account });
    ledger = s.ledger;
    return s;
  };
  try {
    const instanceKey = new Contract(account).getFootprint();
    // The rules an account usually has are asked for along with its counters; only one whose IDs have gone further is
    // asked a second time. This first look only finds out which entries to read: nothing is judged from it.
    const expected = Array.from({ length: MAX_RULES }, (_, id) => dataKey(account, "ContextRuleData", id));
    const look = await read([instanceKey, ...expected]);
    const first = countersOf(instanceOf(look.get(instanceKey)).storage);
    const ruleKeys = Array.from({ length: first.nextId }, (_, id) => dataKey(account, "ContextRuleData", id));
    const second = first.nextId <= MAX_RULES ? look : await read(ruleKeys);
    const signerIds = ruleKeys.flatMap((k) => { const e = second.get(k); return e ? [signerIdOf(record(e))] : []; });

    // Everything once more in a single request: what is judged is one ledger's state.
    const verifierKey = new Contract(pins.webauthnVerifier).getFootprint();
    const signerKeys = [...new Set(signerIds)].map((id) => dataKey(account, "SignerData", id));
    const all = await read([instanceKey, codeKey(pins.accountWasmHash), verifierKey, codeKey(pins.verifierWasmHash), ...ruleKeys, ...signerKeys]);
    const instance = instanceOf(all.get(instanceKey));
    if (instance.wasmHash !== pins.accountWasmHash) fail("CODE_CHANGED");
    if (instanceOf(all.get(verifierKey)).wasmHash !== pins.verifierWasmHash) fail("VERIFIER_CHANGED");
    if (!all.get(codeKey(pins.accountWasmHash)) || !all.get(codeKey(pins.verifierWasmHash))) fail("ARCHIVED");
    const counters = countersOf(instance.storage);
    if (counters.nextId !== first.nextId) fail("UNREADABLE");

    const rules: { ruleId: number; credentialId: string; key: string }[] = [];
    for (const [ruleId, key] of ruleKeys.entries()) {
      const entry = all.get(key);
      if (!entry) continue;
      const signerId = signerIdOf(record(entry));
      const stored = all.get(dataKey(account, "SignerData", signerId));
      if (!stored) fail("ARCHIVED");
      const signer = list(record(stored!).signer);
      if (signer[0] !== "External" || signer.length !== 3) fail("SIGNER_KIND");
      if (signer[1] !== pins.webauthnVerifier) fail("VERIFIER_UNKNOWN");
      const data = Buffer.from(signer[2] as Uint8Array);
      const passkey = passkeys.find((p) => keyData(p).equals(data)) ?? fail("KEY_UNKNOWN");
      if (passkey.removed) fail("KEY_REMOVED");
      if (!passkey.active && passkey.approvedBy === null) fail("KEY_UNKNOWN");
      if (rules.some((r) => r.credentialId === passkey.credentialId)) fail("KEY_DUPLICATE");
      rules.push({ ruleId, credentialId: passkey.credentialId, key: data.toString("hex") });
    }
    // Fewer entries than the account counts: one is archived. More: something else wrote them.
    if (rules.length < counters.count) fail("ARCHIVED");
    if (rules.length > counters.count) fail("UNKNOWN_STATE");
    if (!rules.some((r) => passkeys.find((p) => p.credentialId === r.credentialId)!.active)) fail("NO_PASSKEY");
    const proofHash = createHash("sha256")
      .update(JSON.stringify([account, pins.accountWasmHash, pins.verifierWasmHash, pins.webauthnVerifier, rules.map((r) => [r.ruleId, r.key])])).digest("hex");
    return { verified: true, ledger, proofHash, rules: rules.map(({ ruleId, credentialId }) => ({ ruleId, credentialId })) };
  } catch (error) {
    if (error instanceof Failed) return { verified: false, ledger, reason: error.reason };
    throw error;
  }
}

export interface AccountBinding {
  readonly address: string;
  readonly status: "VERIFIED" | "NOT_VERIFIED";
  readonly reason: BindingFailure | null;
  readonly ledger: number;
  readonly checkedAt: Date;
}

/** A node answered from behind what is already recorded. Told to the caller as a read that could not be made. */
export const behind = () => new Refusal("READ_UNAVAILABLE", { field: "BEHIND" });

export function createAccountBindings(config: AccountPins & { pool: Pool; client: ChainClient }) {
  const { pool, client } = config;

  /** Reads the chain now and records what it showed. Null when the member has no account. */
  async function check(userId: string, minLedger = 0): Promise<AccountBinding | null> {
    const { rows } = await pool.query<{ smart_account: string | null; network_id: string }>("SELECT smart_account, network_id FROM users WHERE id = $1", [userId]);
    const address = rows[0]?.smart_account;
    if (!address) return null;
    // A member of another network has no account on this one.
    if (rows[0]!.network_id !== client.network.networkId) throw new Refusal("NETWORK_MISMATCH");
    const recorded = (await pool.query<{ checked_ledger: string | null }>(
      "SELECT checked_ledger FROM wallet_bindings WHERE user_id = $1 AND network_id = $2 AND epoch = $3 AND address = $4",
      [userId, client.network.networkId, STELLAR_TESTNET_EPOCH, address])).rows[0]?.checked_ledger;
    const found = await inspectAccount(client, address, config, await listCredentials(pool, userId), Math.max(minLedger, Number(recorded ?? 0)))
      .catch((error: unknown) => { throw error instanceof Refusal && error.code === "READ_BEHIND" ? behind() : error; });
    const status = found.verified ? "VERIFIED" : "NOT_VERIFIED";
    const reason = found.verified ? null : found.reason;
    const proofHash = found.verified ? found.proofHash : createHash("sha256").update(`${address}:${found.reason}`).digest("hex");
    const stored = await pool.query<{ checked_at: Date }>(
      `INSERT INTO wallet_bindings (id, user_id, network_id, epoch, address, kind, proof_type, proof_hash, status, reason, capabilities, checked_ledger, checked_at)
       VALUES ($1,$2,$3,$4,$5,'SYNC_ACCOUNT','ONCHAIN_RULES',$6,$7,$8,$9,$10,clock_timestamp())
       ON CONFLICT (user_id, network_id, epoch, address) DO UPDATE SET
         proof_hash = excluded.proof_hash, status = excluded.status, reason = excluded.reason, capabilities = excluded.capabilities,
         checked_ledger = excluded.checked_ledger, checked_at = excluded.checked_at
       WHERE wallet_bindings.checked_ledger IS NULL OR wallet_bindings.checked_ledger <= excluded.checked_ledger
       RETURNING checked_at`,
      [randomUUID(), userId, client.network.networkId, STELLAR_TESTNET_EPOCH, address, proofHash, status, reason,
        found.verified ? ["ACCOUNT"] : [], found.ledger]);
    // A newer read was recorded while this one was under way.
    if (!stored.rows[0]) throw behind();
    return { address, status, reason, ledger: found.ledger, checkedAt: stored.rows[0].checked_at };
  }

  /** For display only: the last check if it is fresh, otherwise a new one. Never a reason to let money move. */
  async function show(userId: string): Promise<AccountBinding | null> {
    const { rows } = await pool.query<{ address: string; status: AccountBinding["status"]; reason: BindingFailure | null; checked_ledger: string; checked_at: Date }>(
      `SELECT w.address, w.status, w.reason, w.checked_ledger, w.checked_at FROM users u
         JOIN wallet_bindings w ON w.user_id = u.id AND w.address = u.smart_account AND w.network_id = u.network_id
        WHERE u.id = $1 AND u.network_id = $2 AND w.epoch = $3 AND w.checked_at > clock_timestamp() - make_interval(secs => $4)`,
      [userId, client.network.networkId, STELLAR_TESTNET_EPOCH, SHOWN_SECONDS]);
    const row = rows[0];
    if (!row) return check(userId);
    return { address: row.address, status: row.status, reason: row.reason, ledger: Number(row.checked_ledger), checkedAt: row.checked_at };
  }

  return {
    check,
    show,
    /** The member's account, verified by a read made now. Every money route that uses the account starts here. */
    async requireVerified(userId: string, minLedger = 0): Promise<string> {
      const binding = await check(userId, minLedger);
      if (!binding) throw new Refusal("MEMBER_ACCOUNT_MISSING");
      if (binding.status !== "VERIFIED") throw new Refusal("ACCOUNT_NOT_VERIFIED", { field: binding.reason! });
      return binding.address;
    },
  };
}

export type AccountBindings = ReturnType<typeof createAccountBindings>;
