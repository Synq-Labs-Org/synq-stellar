/**
 * FIXTURE ports for the funding tests. Nothing here is a network: hashes, ledgers, attestations and events are
 * invented (the CCTP message is the recorded testnet one with amount, hook and nonce rewritten) and prove nothing
 * about a chain. Postgres is real.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { Address, nativeToScVal, scValToNative, StrKey, xdr } from "../../../packages/funding/test/deps.ts";
import type { ChainEvent } from "../../../packages/chain-stellar/src/index.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { ARC, decodeMessage, forwarderHook, STELLAR, type Hex, type SourceReceipt } from "../../../plugins/cctp/src/index.ts";
import recorded from "../../../plugins/cctp/test/fixtures/recorded-testnet.json" with { type: "json" };
import { createFunding, type Action, type Checkpoint, type FundingPorts, type IntentFields, type ReceiverConfig, type Route, type VaultIntent } from "../../../packages/funding/src/index.ts";

export const RECEIVER_WASM = "aa".repeat(32);
export const NOW = 1_000_000;
export const contract = () => StrKey.encodeContract(randomBytes(32));
const hex32 = () => randomBytes(32).toString("hex");

export async function database() {
  const db = await temporaryDatabase();
  const userId = randomUUID(), groupId = randomUUID();
  await db.pool.query("INSERT INTO users (id, display_name, network_id) VALUES ($1, 'FIXTURE member', $2)", [userId, "11".repeat(32)]);
  await db.pool.query("INSERT INTO groups (id, chain_group_id, name, created_by) VALUES ($1, $2, 'FIXTURE group', $3)", [groupId, "22".repeat(32), userId]);
  return { ...db, userId, groupId };
}

// ---- events, encoded as the contracts and the SAC encode them ----
const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const addr = (a: string) => Address.fromString(a).toScVal();
const i128 = (v: bigint) => nativeToScVal(v, { type: "i128" });
const bytes = (h: string) => nativeToScVal(Buffer.from(h, "hex"), { type: "bytes" });
const map = (o: Record<string, xdr.ScVal>) => xdr.ScVal.scvMap(Object.keys(o).sort().map((k) => new xdr.ScMapEntry({ key: sym(k), val: o[k]! })));

export function event(source: string, txHash: string, kind: string, topics: xdr.ScVal[], value: xdr.ScVal): ChainEvent {
  return { eventId: `FIXTURE-${hex32()}`, contract: source, ledger: 100, txHash, kind,
    body: { topics: [sym(kind), ...topics].map((t) => t.toXdr("base64")), value: value.toXdr("base64") } };
}
export const deposited = (vault: string, tx: string, member: string, amount: bigint, shares: bigint) =>
  event(vault, tx, "deposited", [addr(member)], map({ amount: i128(amount), shares: i128(shares) }));
export const finalized = (receiver: string, tx: string, intentId: string, amount: bigint, shares: bigint) =>
  event(receiver, tx, "finalized", [bytes(intentId)], map({ amount: i128(amount), shares: i128(shares) }));
export const transferred = (asset: string, tx: string, from: string, to: string, amount: bigint, muxId: bigint | null) =>
  event(asset, tx, "transfer", [addr(from), addr(to)], muxId === null ? i128(amount) : map({ amount: i128(amount), to_muxed_id: nativeToScVal(muxId, { type: "u64" }) }));

// ---- CCTP messages built from the recorded one ----
export function messagesFor(amount6: bigint, receiver: string, intentId: string) {
  const template = Buffer.from(recorded.iris.body.messages[0]!.message.slice(2), "hex").subarray(0, 148 + 228);
  const m = Buffer.concat([template, Buffer.from(forwarderHook(receiver, intentId).slice(2), "hex")]);
  m.writeBigUInt64BE(amount6, 148 + 68 + 24);
  const nonce = randomBytes(32);
  nonce.copy(m, 12);
  const source = Buffer.from(m);
  source.fill(0, 12, 44);
  source.fill(0, 144, 148);
  return { source: `0x${source.toString("hex")}` as Hex, attested: `0x${m.toString("hex")}` as Hex, nonce: nonce.toString("hex") };
}

export function sourceReceipt(message: Hex): SourceReceipt {
  const body = message.slice(2);
  const word = (n: number) => n.toString(16).padStart(64, "0");
  return { status: "success", logs: [{ address: ARC.messageTransmitter, topics: [recorded.burn.logs.find((l) => l.address.toLowerCase() === ARC.messageTransmitter.toLowerCase())!.topics[0]!],
    data: `0x${word(32)}${word(body.length / 2)}${body.padEnd(Math.ceil(body.length / 64) * 64, "0")}` }] };
}

// ---- the fixture chain ----
export class Fixture {
  now = NOW;
  route = { enabled: true, failures: [] as string[] };
  receivers = new Map<string, ReceiverConfig>();
  intents = new Map<string, VaultIntent>();
  used = new Set<string>();
  balances = new Map<string, bigint>();
  events: ChainEvent[] = [];
  receipts = new Map<string, SourceReceipt>();
  broadcasts: string[] = [];
  executed: Action[] = [];
  private results = new Map<string, { state: "CONFIRMED" | "REJECTED"; txHash: string | null }>();
  nonces = new Map<string, string>();
  attestationAnswers: Awaited<ReturnType<FundingPorts["attestations"]["poll"]>>[] = [];
  attestation = new Map<string, { message: Hex; attestation: Hex }>();
  private byMessage = new Map<string, { nonce: string; receiver: string; amount: bigint }>();
  private usedIntents = new Set<string>();
  private signed = 0;

  ports(): FundingPorts {
    return {
      receiverWasmHash: RECEIVER_WASM,
      now: () => this.now,
      route: async () => this.route,
      attestations: { poll: async (_domain, tx) => this.attestationAnswers.shift() ?? (this.attestation.has(tx) ? { status: "complete", messages: [this.attestation.get(tx)!] } : { status: "pending" }) },
      source: {
        receipt: async (hash) => this.receipts.get(hash) ?? null,
        broadcast: async (raw) => { this.broadcasts.push(raw); },
      },
      stellar: {
        isNonceUsed: async (n) => this.used.has(n),
        receiverConfig: async (r) => this.receivers.get(r) ?? null,
        vaultIntent: async (_v, id) => this.intents.get(id) ?? null,
        intentLive: async (_v, id) => !this.usedIntents.has(id) && this.now < Number(this.intents.get(id)?.expiresAt ?? 0),
        balance: async (_a, holder) => this.balances.get(holder) ?? 0n,
        deposited: async (i) => this.usedIntents.has(i.id),
        events: async (contracts) => this.events.filter((e) => contracts.includes(e.contract)),
        confirmedTx: async (key) => this.results.get(key)?.txHash ?? null,
        execute: async (action) => {
          // Like the pipeline: one action key, one effect.
          const before = this.results.get(action.actionKey);
          if (before) return before;
          this.executed.push(action);
          const ok = this.apply(action);
          const result = ok ? { state: "CONFIRMED" as const, txHash: ok } : { state: "REJECTED" as const, txHash: null };
          this.results.set(action.actionKey, result);
          return result;
        },
      },
    };
  }

  private apply(action: Action): string | null {
    if (action.fn === "mint_and_forward") return this.mint(`0x${Buffer.from(scValToNative(action.args[0]!) as Uint8Array).toString("hex")}` as Hex);
    if (action.fn === "finalize") return this.finalizeReceiver(action.contract);
    return this.recoverReceiver(action.contract);
  }

  /** Also what a third-party relayer would do. */
  mint(message: Hex): string | null {
    const m = this.byMessage.get(message);
    if (!m || this.used.has(m.nonce)) return null;
    this.used.add(m.nonce);
    this.balances.set(m.receiver, (this.balances.get(m.receiver) ?? 0n) + m.amount);
    return hex32();
  }

  /** Also what anyone may call on chain. */
  finalizeReceiver(receiver: string): string | null {
    const c = this.receivers.get(receiver)!;
    const intent = this.intents.get(c.intentId)!;
    const balance = this.balances.get(receiver) ?? 0n;
    const amount = balance < intent.maxAmount ? balance : intent.maxAmount;
    if (this.usedIntents.has(c.intentId) || amount <= 0n || this.now >= Number(intent.expiresAt)) return null;
    const tx = hex32();
    this.usedIntents.add(c.intentId);
    this.balances.set(receiver, balance - amount);
    this.events.push(deposited(c.vault, tx, c.member, amount, amount), finalized(receiver, tx, c.intentId, amount, amount));
    return tx;
  }

  private recoverReceiver(receiver: string): string | null {
    const c = this.receivers.get(receiver)!;
    const amount = this.balances.get(receiver) ?? 0n;
    if (amount <= 0n) return null;
    const tx = hex32();
    this.balances.set(receiver, 0n);
    this.events.push(event(receiver, tx, "recovered", [bytes(c.intentId)], map({ amount: i128(amount) })));
    return tx;
  }

  /** A real signature is not needed by the service's own checks beyond what preflight reads, so tests sign with a throwaway key. */
  countSignature() { this.signed++; }
  get signatures() { return this.signed; }

  register(intent: { id: string; vault: string; asset: string; member: string; recovery: string; receiver: string | null; amount: bigint; minShares: bigint; mandateHash: string; expiresAt: number }) {
    if (!intent.receiver) return;
    this.receivers.set(intent.receiver, { wasmHash: RECEIVER_WASM, vault: intent.vault, asset: intent.asset, intentId: intent.id, member: intent.member, recovery: intent.recovery });
    this.intents.set(intent.id, { id: intent.id, member: intent.member, receiver: intent.receiver, maxAmount: intent.amount, minShares: intent.minShares, mandateHash: intent.mandateHash, expiresAt: BigInt(intent.expiresAt) });
  }

  /** The burn exists on the source chain and Circle has attested it. */
  burnLanded(sourceTx: string, intent: { id: string; receiver: string | null; amount: bigint }) {
    const m = messagesFor(intent.amount / 10n, intent.receiver!, intent.id);
    this.receipts.set(sourceTx, sourceReceipt(m.source));
    this.attestation.set(sourceTx, { message: m.attested, attestation: "0x01" });
    this.byMessage.set(m.attested, { nonce: m.nonce, receiver: intent.receiver!, amount: intent.amount });
    return { ...m, sender: decodeMessage(m.attested).body.messageSender };
  }
}

export function fields(db: { userId: string; groupId: string }, route: Route, over: Partial<IntentFields> = {}): IntentFields {
  return {
    route, networkId: "11".repeat(32), groupId: db.groupId, userId: db.userId, member: contract(), vault: contract(),
    receiver: route === "NATIVE" ? null : contract(), asset: STELLAR.usdc, amount: 10_000_000n, mandateHash: hex32(), minShares: 1n,
    expiresAt: NOW + 86_400, recovery: contract(), maxFee: 0n, clientKey: hex32(), ...over,
  };
}

export async function readyDeposit(db: Awaited<ReturnType<typeof database>>, chain: Fixture, route: Route, over: Partial<IntentFields> = {}) {
  const funding = createFunding(db.pool, chain.ports());
  const { intent } = await funding.createDeposit(fields(db, route, over));
  chain.register(intent);
  await funding.markReady(intent.id);
  const dieAt = (point: Checkpoint) => createFunding(db.pool, chain.ports(), { checkpoint: (p) => { if (p === point) throw new Error(`crash ${point}`); } });
  return { funding, intent, dieAt };
}
