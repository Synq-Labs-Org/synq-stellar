/**
 * FIXTURE, never live evidence: a real database with every migration, and a stand-in for the chain that keeps receivers,
 * balances, used nonces and events, and answers one action key once, as the pipeline does.
 */
import { createHash, randomUUID } from "node:crypto";
import { Address, Keypair, nativeToScVal, scValToNative, StrKey, xdr } from "@stellar/stellar-sdk";
import type { ChainEvent } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import {
  createArrivalFollower, createArrivalStore, expectedReceiverConfig, normalizeArrivalRequest,
  type ArrivalAction, type ArrivalChainPort, type ArrivalClaimStatus, type ArrivalIntent, type ArrivalReceiverConfig, type ArrivalReceiverInfo,
} from "@sync-stellar/funding";
import {
  ARC, ARRIVAL_RECEIVER, STELLAR, arrivalHook, decodeMessage, verifiedArrivalReceiver, type ArrivalKind, type AttestationSource, type Hex,
} from "@sync-stellar/plugin-cctp";
import { createUser } from "../../../apps/api/test/support.ts";
import recorded from "../../../plugins/cctp/test/fixtures/recorded-testnet.json" with { type: "json" };
import { createDatabase } from "../../../tests/integration/tenancy/database.ts";

/** One USDC: the amount of the recorded message the synthetic ones are cut from. */
export const UNIT = 10_000_000n;
export const hex32 = () => createHash("sha256").update(randomUUID()).digest("hex");
export const contract = () => StrKey.encodeContract(createHash("sha256").update(randomUUID()).digest());
export const wallet = () => Keypair.random().publicKey();

const scMap = (entries: [string, xdr.ScVal][]) =>
  xdr.ScVal.scvMap(entries.map(([key, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val })));
const b64 = (v: xdr.ScVal) => v.toXdr("base64");

interface Receiver { config: ArrivalReceiverConfig; codeHash: string; finalized: boolean }
type Result = { state: string; txHash: string | null };

export class World implements ArrivalChainPort {
  time = Math.floor(Date.now() / 1000);
  ledger = 6_400_000;
  readonly receivers = new Map<string, Receiver>();
  readonly balances = new Map<string, bigint>();
  readonly noTrustline = new Set<string>();
  readonly nonces = new Map<string, string>();
  readonly executions = new Map<string, Result>();
  readonly log: ChainEvent[] = [];
  /** Sends that moved something, in order. */
  readonly effects: string[] = [];
  /** The next send of this kind is refused by the chain. */
  refuseNext: ArrivalAction["kind"] | null = null;

  now() { return this.time; }
  async latestLedger() { return this.ledger; }
  /** Ledgers the shared receiver code still has to live. */
  codeLedgersLeft = 120 * 17_280;
  async receiverCodeLedgersLeft() { return this.codeLedgersLeft; }

  async receiverInfo(address: string): Promise<ArrivalReceiverInfo> {
    const r = this.receivers.get(address);
    return r ? { exists: true, codeHash: r.codeHash, config: r.config, finalized: r.finalized }
      : { exists: false, codeHash: null, config: null, finalized: null };
  }
  async verifyAccount(address: string) {
    if (this.noTrustline.has(address)) throw new Refusal("ACCOUNT_NOT_VERIFIED", { field: "TRUSTLINE_MISSING" });
  }
  async isNonceUsed(nonce: string) { return this.nonces.has(nonce); }
  async confirmedTx(actionKey: string) {
    const r = this.executions.get(actionKey);
    return r?.state === "CONFIRMED" ? r.txHash : null;
  }
  async mintTx(nonce: string) { return this.nonces.get(nonce) ?? null; }
  async events(contracts: readonly string[]) { return this.log.filter((e) => contracts.includes(e.contract)); }
  async balance(_token: string, holder: string) { return this.balances.get(holder) ?? 0n; }

  async execute(action: ArrivalAction): Promise<Result> {
    const done = this.executions.get(action.actionKey);
    if (done) return done;
    const result = this.apply(action, createHash("sha256").update(action.actionKey).digest("hex"));
    this.executions.set(action.actionKey, result);
    return result;
  }

  private apply(action: ArrivalAction, txHash: string): Result {
    const failed = { state: "FAILED", txHash };
    if (this.refuseNext === action.kind) {
      this.refuseNext = null;
      return failed;
    }
    if (action.kind === "CCTP_MINT") {
      const message = Buffer.from(scValToNative(action.args[0]!) as Uint8Array);
      return this.mint(`0x${message.toString("hex")}`, txHash) ? { state: "CONFIRMED", txHash } : failed;
    }
    const ok = action.kind === "RECEIVER_FINALIZE" ? this.finalize(action.contract, txHash) : this.recover(action.contract, txHash);
    return ok ? { state: "CONFIRMED", txHash } : failed;
  }

  /** Anybody may send any of these three; the tests call them as strangers too. */
  mint(message: Hex, txHash = hex32()): boolean {
    const nonce = decodeMessage(message).nonce;
    if (this.nonces.has(nonce)) return false;
    this.nonces.set(nonce, txHash);
    const to = Buffer.from(message.slice(2), "hex").subarray(408, 464).toString("ascii");
    this.balances.set(to, (this.balances.get(to) ?? 0n) + UNIT);
    this.effects.push("mint");
    return true;
  }

  finalize(address: string, txHash = hex32()): boolean {
    const r = this.receivers.get(address);
    const balance = this.balances.get(address) ?? 0n;
    if (!r || r.finalized || this.time >= r.config.expiresAt || balance < r.config.minAmount) return false;
    const amount = balance > r.config.maxAmount ? r.config.maxAmount : balance;
    r.finalized = true;
    this.move(address, r.config.recipient, amount);
    this.emit("finalized", address, r.config.claimId, amount, "recipient", r.config.recipient, txHash);
    this.effects.push("finalize");
    return true;
  }

  recover(address: string, txHash = hex32()): boolean {
    const r = this.receivers.get(address);
    const balance = this.balances.get(address) ?? 0n;
    if (!r || balance <= 0n || (!r.finalized && this.time < r.config.expiresAt)) return false;
    this.move(address, r.config.recovery, balance);
    this.emit("recovered", address, r.config.claimId, balance, "recovery", r.config.recovery, txHash);
    this.effects.push("recover");
    return true;
  }

  private move(from: string, to: string, amount: bigint) {
    this.balances.set(from, this.balances.get(from)! - amount);
    this.balances.set(to, (this.balances.get(to) ?? 0n) + amount);
  }

  private emit(kind: string, at: string, claimId: string, amount: bigint, field: string, to: string, txHash: string) {
    this.log.push({
      eventId: `${kind}:${txHash}`, contract: at, ledger: this.ledger, txHash, kind,
      body: {
        topics: [b64(xdr.ScVal.scvSymbol(kind)), b64(nativeToScVal(Buffer.from(claimId, "hex"), { type: "bytes" }))],
        value: b64(scMap([["amount", nativeToScVal(amount, { type: "i128" })], [field, Address.fromString(to).toScVal()]])),
      },
    });
  }

  deployReceiver(address: string, config: ArrivalReceiverConfig, codeHash: string = ARRIVAL_RECEIVER.codeHash) {
    this.receivers.set(address, { config, codeHash, finalized: false });
  }
}

/** A synthetic burn towards this arrival's receiver: what the source chain emits and what is attested. */
export function burnFor(intent: Pick<ArrivalIntent, "kind" | "claimId"> & { destination: { address: string } }, attestNonce = hex32()) {
  const base = Buffer.from(recorded.iris.body.messages[0]!.message.slice(2), "hex");
  const recipient = verifiedArrivalReceiver({ address: intent.destination.address, kind: intent.kind, codeHash: ARRIVAL_RECEIVER.codeHash });
  const attested = Buffer.concat([base.subarray(0, 376), Buffer.from(arrivalHook(recipient, intent.claimId).slice(2), "hex")]);
  Buffer.from(attestNonce, "hex").copy(attested, 12);
  const emitted = Buffer.from(attested);
  emitted.fill(0, 12, 44);
  emitted.fill(0, 144, 148);
  emitted.fill(0, 312, 376);
  return { tx: `0x${hex32()}`, message: `0x${attested.toString("hex")}` as Hex, emitted: `0x${emitted.toString("hex")}` as Hex, nonce: attestNonce };
}
export type Burn = ReturnType<typeof burnFor>;

/** The source chain and the attestation service, holding whatever burns a test made. */
export class Source {
  readonly burns = new Map<string, Burn>();
  add(burn: Burn) {
    this.burns.set(burn.tx, burn);
    return burn;
  }
  async receipt(tx: string) {
    const burn = this.burns.get(tx);
    if (!burn) return null;
    const message = burn.emitted.slice(2);
    const word = (n: number) => n.toString(16).padStart(64, "0");
    return {
      status: "success" as const,
      logs: [{
        address: ARC.messageTransmitter, topics: ["0x8c5261668696ce22758910d05bab8f186d6eb247ceac2af2e82c7dc17669b036"],
        data: `0x${word(32)}${word(message.length / 2)}${message}`,
      }],
    };
  }
  readonly attestations: AttestationSource = {
    poll: async (_domain, tx) => {
      const burn = this.burns.get(tx);
      return burn ? { status: "complete", messages: [{ message: burn.message, attestation: "0x1234" }] } : { status: "pending" };
    },
  } as AttestationSource;
}

export async function createArrivalWorld() {
  const db = await createDatabase();
  const world = new World();
  const source = new Source();
  const statuses = new Map<string, ArrivalClaimStatus>();
  const networkId = createHash("sha256").update("net").digest("hex");
  const newStore = () => createArrivalStore({
    pool: db.pool, networkId, invoiceStatus: async (arrival) => statuses.get(arrival.claimRef!) ?? { claimable: true },
  });
  const store = newStore();
  return {
    db, world, source, statuses, store, newStore, networkId,
    follower: () => createArrivalFollower({ store: newStore(), chain: world, source, attestations: source.attestations }),
    /** An arrival whose receiver is deployed and whose burn has been given out. */
    async issued(kind: ArrivalKind = "INVOICE", sameInvoiceAs?: { payee: string; claimRef: string; intent: ArrivalIntent }) {
      const userId = await createUser(db.pool, "Payer");
      const own = contract();
      const payee = sameInvoiceAs?.payee ?? (kind === "INVOICE" ? wallet() : own);
      const address = contract();
      const intent = normalizeArrivalRequest({
        kind, sourceDomain: ARC.domain, claimId: sameInvoiceAs?.intent.claimId ?? hex32(), amountAtoms: UNIT, maxFeeAtoms: 0n, recovery: own,
        destination: { type: "RECEIVER", address, recipient: payee, expiresAt: world.time + 3600 },
      });
      world.deployReceiver(address, expectedReceiverConfig(intent));
      const claimRef = sameInvoiceAs?.claimRef ?? (kind === "INVOICE" ? randomUUID() : null);
      await store.insert(intent, userId, randomUUID(), claimRef);
      // The database holds one live receiver for an invoice, so a second is written as if held after the first ran out.
      await store.markBurnIssued(intent.id, sameInvoiceAs?.intent.destination.type === "RECEIVER" ? sameInvoiceAs.intent.destination.expiresAt : world.time);
      const d = intent.destination as { address: string };
      return { userId, intent, own, payee, address, claimRef: claimRef!, burn: () => source.add(burnFor({ ...intent, destination: d })) };
    },
    close: () => db.drop(),
  };
}
export type ArrivalWorld = Awaited<ReturnType<typeof createArrivalWorld>>;
export const usdc = STELLAR.usdc;
