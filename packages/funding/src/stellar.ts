/** The real StellarPort over chain-stellar, plus the vault and receiver encodings the funding routes need. */
import { Address, Contract, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import { cursorLedger, pollEvents, readBalances, readContract, type ChainClient, type ChainEvent, type createPipeline, type EventCursor } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { ledgerEntries, type Queryable } from "@sync-stellar/ledger";
import { isNonceUsedCall } from "@sync-stellar/plugin-cctp";
import type { DepositIntent } from "./intent.ts";
import type { Action, ReceiverConfig, StellarPort, VaultIntent } from "./ports.ts";

const bytes32 = (hex: string) => nativeToScVal(Buffer.from(hex, "hex"), { type: "bytes" });
const hexOf = (v: unknown) => Buffer.from(v as Uint8Array).toString("hex");

/** `vault.register_intent` argument (contract ABI section 3). Map keys are in sorted order. The member signs it. */
export function registerIntentArgs(i: DepositIntent): xdr.ScVal[] {
  if (i.receiver === null) throw new Refusal("INTENT_HAS_NO_RECEIVER", { id: i.id });
  const entry = (key: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val });
  const address = (a: string) => Address.fromString(a).toScVal();
  return [xdr.ScVal.scvMap([
    entry("expires_at", nativeToScVal(BigInt(i.expiresAt), { type: "u64" })),
    entry("id", bytes32(i.id)),
    entry("mandate_hash", bytes32(i.mandateHash)),
    entry("max_amount", nativeToScVal(i.amount, { type: "i128" })),
    entry("member", address(i.member)),
    entry("min_shares", nativeToScVal(i.minShares, { type: "i128" })),
    entry("receiver", address(i.receiver)),
  ])];
}

export function decodeVaultIntent(value: unknown): VaultIntent | null {
  if (value === null || value === undefined) return null;
  const v = value as Record<string, unknown>;
  return { id: hexOf(v.id), member: String(v.member), receiver: String(v.receiver), maxAmount: v.max_amount as bigint, minShares: v.min_shares as bigint,
    mandateHash: hexOf(v.mandate_hash), expiresAt: v.expires_at as bigint };
}

/** The receiver has no view for its constructor values, so they are read from its instance entry. */
export function decodeReceiverInstance(instance: xdr.ScVal): ReceiverConfig | null {
  if (instance.type !== "scvContractInstance") return null;
  const { executable, storage } = instance.instance;
  if (executable.type !== "contractExecutableWasm") return null;
  const config = storage?.find((e) => (scValToNative(e.key) as unknown[])[0] === "Config");
  if (!config) return null;
  const c = scValToNative(config.val) as Record<string, unknown>;
  return { wasmHash: Buffer.from(executable.wasmHash.toXdr()).toString("hex"), vault: String(c.vault), asset: String(c.asset),
    intentId: hexOf(c.intent_id), member: String(c.member), recovery: String(c.recovery) };
}

export interface StellarPortDeps {
  readonly client: ChainClient;
  readonly pipeline: ReturnType<typeof createPipeline>;
  /** Fee account of the relayer; its signer is inside the pipeline. */
  readonly source: string;
  readonly maxFeeStroops: bigint;
  /** Events an indexer already stored, so a proof older than RPC retention is still found. */
  readonly db: Queryable;
}

export function createStellarPort(deps: StellarPortDeps): StellarPort {
  const { client } = deps;
  const read = async (contract: string, fn: string, args: xdr.ScVal[]) => (await readContract(client, contract, fn, args)).value;

  async function rpcEvents(contracts: string[], ledger?: number): Promise<ChainEvent[]> {
    const server = await client.rpc();
    const health = await server.getHealth();
    const events: ChainEvent[] = [];
    let cursor: EventCursor | undefined;
    for (let page = 0; page < 200; page++) {
      const result = await pollEvents(client, { contracts, limit: 100, ...(cursor ? { cursor } : { startLedger: ledger ?? health.oldestLedger + 1 }) });
      if (result.gap || !result.next) throw new Refusal("EVENT_GAP");
      events.push(...result.events);
      if (ledger !== undefined && (result.events.some((e) => e.ledger > ledger) || cursorLedger(result.next.cursor) > ledger)) return events;
      if (result.events.length === 0 && (result.next.cursor === cursor?.cursor || cursorLedger(result.next.cursor) >= health.latestLedger)) return events;
      cursor = result.next;
    }
    throw new Refusal("EVENT_PAGE_LIMIT");
  }

  return {
    async isNonceUsed(nonce) {
      const call = isNonceUsedCall(nonce);
      const value = await read(call.contract, call.fn, call.args);
      if (typeof value !== "boolean") throw new Refusal("READ_FAILED", { fn: call.fn });
      return value;
    },
    async receiverConfig(receiver) {
      const data = (await ledgerEntries(client, new Contract(receiver).getFootprint())).entries[0]?.val;
      return data?.type === "contractData" ? decodeReceiverInstance(data.contractData.val) : null;
    },
    vaultIntent: async (vault, id) => decodeVaultIntent(await read(vault, "intent", [bytes32(id)])),
    intentLive: async (vault, id) => (await read(vault, "intent_live", [bytes32(id)])) === true,
    balance: async (token, holder) => (await readBalances(client, [{ token, holder }]))[0]!.atoms,
    async deposited(i, conclusiveAfter) {
      // The receiver's `Finalized` flag, or the vault's used key of a direct deposit.
      const [contract, key] = i.receiver === null
        ? [i.vault, [xdr.ScVal.scvSymbol("UsedDeposit"), Address.fromString(i.member).toScVal(), bytes32(i.id)]]
        : [i.receiver, [xdr.ScVal.scvSymbol("Finalized")]];
      // Taken before the entry is read: the answer must be at least this recent.
      const closed = conclusiveAfter === undefined ? null : Number((await (await client.rpc()).getLatestLedger()).closeTime);
      const found = (await ledgerEntries(client, xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
        contract: Address.fromString(contract).toScAddress(), key: xdr.ScVal.scvVec(key), durability: xdr.ContractDataDurability.persistent,
      })))).entries.length > 0;
      if (!found && closed !== null && closed <= conclusiveAfter!) throw new Refusal("RPC_LAGGING");
      return found;
    },
    async events(contracts, ledger) {
      const { rows } = await deps.db.query<{ event_id: string; contract: string; ledger: string; tx_hash: string; kind: string; body: ChainEvent["body"] }>(
        "SELECT event_id, contract, ledger, tx_hash, kind, body FROM chain_events WHERE network_id = $1 AND contract = ANY($2)", [client.network.networkId, contracts]);
      const found = new Map(rows.map((r) => [r.event_id, { eventId: r.event_id, contract: r.contract, ledger: Number(r.ledger), txHash: r.tx_hash, kind: r.kind, body: r.body }]));
      for (const e of await rpcEvents(contracts, ledger)) found.set(e.eventId, e);
      return [...found.values()];
    },
    async confirmedTx(actionKey) {
      const { rows } = await deps.db.query<{ tx_hash: string | null }>(
        "SELECT tx_hash FROM executions WHERE action_key = $1 AND state IN ('CONFIRMED', 'RECONCILED')", [actionKey]);
      return rows[0]?.tx_hash ?? null;
    },
    async execute(action: Action) {
      const record = await deps.pipeline.run({
        actionKey: action.actionKey, kind: action.kind, groupId: action.groupId, source: deps.source,
        call: { contract: action.contract, fn: action.fn, args: action.args }, auth: [], maxFeeStroops: deps.maxFeeStroops,
      });
      return { state: record.state, txHash: record.txHash, denialCode: record.denialCode };
    },
  };
}
