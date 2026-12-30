/** The real ArrivalChainPort over chain-stellar. Reads are fresh each time; sends go through the one pipeline. */
import { createHash } from "node:crypto";
import { Address, Asset, Keypair, nativeToScVal, StrKey, xdr } from "@stellar/stellar-sdk";
import {
  cursorLedger, pollEvents, readContract, readContractIdentity, type ChainClient, type ChainEvent, type createPipeline, type EventCursor,
} from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { ledgerEntries, type Queryable } from "@sync-stellar/ledger";
import { ARRIVAL_RECEIVER, DEPOSIT_RECEIVER_CODE_HASH, STELLAR } from "@sync-stellar/plugin-cctp";
import { createStellarPort } from "../stellar.ts";
import type { ArrivalReceiverConfig } from "./model.ts";
import type { ArrivalChainPort, ArrivalReceiverInfo } from "./ports.ts";

const EVENT_PAGES = 200;

/** The receiver's address salt: SHA-256 of the XDR of its constructor tuple, as its `salt()` computes it. */
export function receiverSalt(c: ArrivalReceiverConfig): Buffer {
  const address = (a: string) => Address.fromString(a).toScVal();
  const i128 = (v: bigint) => nativeToScVal(v, { type: "i128" });
  const tuple = xdr.ScVal.scvVec([
    address(c.asset), address(c.recipient), xdr.ScVal.scvBytes(Buffer.from(c.claimId, "hex")), i128(c.minAmount), i128(c.maxAmount),
    address(c.recovery), nativeToScVal(BigInt(c.expiresAt), { type: "u64" }),
  ]);
  return createHash("sha256").update(tuple.toXdr()).digest();
}

/** The constructor's arguments, in its order. */
export function receiverArgs(c: ArrivalReceiverConfig): xdr.ScVal[] {
  const address = (a: string) => Address.fromString(a).toScVal();
  const i128 = (v: bigint) => nativeToScVal(v, { type: "i128" });
  return [
    address(c.asset), address(c.recipient), xdr.ScVal.scvBytes(Buffer.from(c.claimId, "hex")), i128(c.minAmount), i128(c.maxAmount),
    address(c.recovery), nativeToScVal(BigInt(c.expiresAt), { type: "u64" }),
  ];
}

export function decodeReceiverConfig(value: unknown): ArrivalReceiverConfig | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (!(v.claim_id instanceof Uint8Array) || typeof v.min_amount !== "bigint" || typeof v.max_amount !== "bigint" || typeof v.expires_at !== "bigint") return null;
  return {
    asset: String(v.asset), recipient: String(v.recipient), claimId: Buffer.from(v.claim_id).toString("hex"), minAmount: v.min_amount,
    maxAmount: v.max_amount, recovery: String(v.recovery), expiresAt: Number(v.expires_at),
  };
}

/** A G account, or the one behind an M address, exists and holds an authorized USDC trustline. */
export async function assertUsdcTrustline(client: ChainClient, address: string): Promise<void> {
  const account = StrKey.isValidMed25519PublicKey(address)
    ? StrKey.encodeEd25519PublicKey(StrKey.decodeMed25519PublicKey(address).subarray(0, 32)) : address;
  const [code, issuer] = STELLAR.usdcAsset.split(":") as [string, string];
  const accountId = Keypair.fromPublicKey(account).xdrPublicKey();
  const key = xdr.LedgerKey.trustline(new xdr.LedgerKeyTrustLine({ accountId, asset: new Asset(code, issuer).toTrustLineXdrObject() }));
  const server = await client.rpc();
  // A read that failed proves nothing either way.
  const response = await server.getLedgerEntries(key).catch(() => { throw new Refusal("READ_UNAVAILABLE"); });
  const data = response.entries[0]?.val;
  if (!data) throw new Refusal("ACCOUNT_NOT_VERIFIED", { field: "TRUSTLINE_MISSING" });
  if (data.type !== "trustline") throw new Refusal("READ_UNAVAILABLE");
  // Bit 0 is AUTHORIZED_FLAG.
  if ((data.trustLine.flags & 1) === 0) throw new Refusal("ACCOUNT_NOT_VERIFIED", { field: "TRUSTLINE_NOT_AUTHORIZED" });
}

export interface ArrivalChainDeps {
  readonly client: ChainClient;
  readonly pipeline: ReturnType<typeof createPipeline>;
  /** Fee account of the relayer; its signer is inside the pipeline. */
  readonly source: string;
  readonly maxFeeStroops: bigint;
  readonly db: Queryable;
  /** Throws unless this contract address is a passkey account that may receive. Without it no contract is accepted. */
  readonly account?: (address: string) => Promise<void>;
  readonly now?: () => number;
}

export function createArrivalChainPort(deps: ArrivalChainDeps): ArrivalChainPort & {
  mintTx(nonce: string, fromLedger: number): Promise<string | null>;
} {
  const { client } = deps;
  const stellar = createStellarPort(deps);

  async function events(contracts: readonly string[], fromLedger?: number): Promise<ChainEvent[]> {
    const { rows } = await deps.db.query<{ event_id: string; contract: string; ledger: string; tx_hash: string; kind: string; body: ChainEvent["body"] }>(
      "SELECT event_id, contract, ledger, tx_hash, kind, body FROM chain_events WHERE network_id = $1 AND contract = ANY($2) AND ledger >= $3",
      [client.network.networkId, contracts, fromLedger ?? 0]);
    const found = new Map(rows.map((r) => [r.event_id, { eventId: r.event_id, contract: r.contract, ledger: Number(r.ledger), txHash: r.tx_hash, kind: r.kind, body: r.body }]));
    const health = await (await client.rpc()).getHealth();
    // Older than the node keeps, only what an indexer stored can be seen.
    const start = Math.max(fromLedger ?? 0, health.oldestLedger + 1);
    let cursor: EventCursor | undefined;
    for (let page = 0; page < EVENT_PAGES; page++) {
      const result = await pollEvents(client, { contracts: [...contracts], limit: 100, ...(cursor ? { cursor } : { startLedger: start }) });
      if (result.gap || !result.next) throw new Refusal("EVENT_GAP");
      for (const e of result.events) found.set(e.eventId, e);
      if (result.events.length === 0 && (result.next.cursor === cursor?.cursor || cursorLedger(result.next.cursor) >= health.latestLedger)) return [...found.values()];
      cursor = result.next;
    }
    throw new Refusal("EVENT_PAGE_LIMIT");
  }

  /** The deposit receiver's own configuration, the intent its vault holds under that id, and whether it has paid. */
  async function depositReceiver(address: string): Promise<Pick<ArrivalReceiverInfo, "finalized" | "group">> {
    const c = await stellar.receiverConfig(address);
    if (!c) return { finalized: null };
    // The receiver has no view for it: paying once is remembered in a `Finalized` entry.
    const flag = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
      contract: Address.fromString(address).toScAddress(), key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Finalized")]),
      durability: xdr.ContractDataDurability.persistent,
    }));
    const [registered, finalized] = await Promise.all([
      stellar.vaultIntent(c.vault, c.intentId), ledgerEntries(client, flag).then((found) => found.entries.length > 0),
    ]);
    return {
      finalized,
      group: {
        vault: c.vault, asset: c.asset, intentId: c.intentId, member: c.member, recovery: c.recovery,
        registered: registered && { member: registered.member, receiver: registered.receiver, maxAmount: registered.maxAmount, expiresAt: Number(registered.expiresAt) },
      },
    };
  }

  return {
    now: deps.now ?? (() => Math.floor(Date.now() / 1000)),
    latestLedger: async () => (await (await client.rpc()).getLatestLedger()).sequence,

    async receiverCodeLedgersLeft() {
      const key = xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(ARRIVAL_RECEIVER.codeHash, "hex") }));
      const response = await (await client.rpc()).getLedgerEntries(key).catch(() => { throw new Refusal("READ_UNAVAILABLE"); });
      const entry = response.entries[0];
      if (!entry) return 0;
      if (entry.liveUntilLedgerSeq === undefined) throw new Refusal("READ_UNAVAILABLE");
      return Math.max(0, entry.liveUntilLedgerSeq - response.latestLedger);
    },

    async receiverInfo(address): Promise<ArrivalReceiverInfo> {
      let codeHash: string | null;
      try {
        codeHash = (await readContractIdentity(client, address)).wasmHash;
      } catch (error) {
        if (error instanceof Refusal && error.code === "CONTRACT_NOT_FOUND") return { exists: false, codeHash: null, config: null, finalized: null };
        throw error;
      }
      if (codeHash === DEPOSIT_RECEIVER_CODE_HASH) return { exists: true, codeHash, config: null, ...await depositReceiver(address) };
      // Other code is asked nothing: it could answer anything.
      if (codeHash !== ARRIVAL_RECEIVER.codeHash) return { exists: true, codeHash, config: null, finalized: null };
      const config = decodeReceiverConfig((await readContract(client, address, "config")).value);
      const finalized = (await readContract(client, address, "is_finalized")).value;
      return { exists: true, codeHash, config, finalized: typeof finalized === "boolean" ? finalized : null };
    },

    async verifyAccount(address) {
      if (!StrKey.isValidContract(address)) return assertUsdcTrustline(client, address);
      if (!deps.account) throw new Refusal("ACCOUNT_NOT_VERIFIED", { field: "CONTRACT" });
      await deps.account(address);
    },

    isNonceUsed: (nonce) => stellar.isNonceUsed(nonce),
    confirmedTx: (actionKey) => stellar.confirmedTx!(actionKey),
    balance: (token, holder) => stellar.balance(token, holder),
    // The pipeline takes no group for these permissionless calls.
    execute: (action) => stellar.execute({ ...action, groupId: action.groupId ?? (null as unknown as string) }),
    events,

    /** The transaction whose MessageTransmitter event carries this nonce: whoever sent the mint. */
    async mintTx(nonce, fromLedger) {
      const wanted = Buffer.from(nonce, "hex");
      const carries = (x: string) => Buffer.from(x, "base64").includes(wanted);
      const found = (await events([STELLAR.messageTransmitter], fromLedger)).find((e) => e.body.topics.some(carries) || carries(e.body.value));
      return found?.txHash.toLowerCase() ?? null;
    },
  };
}
