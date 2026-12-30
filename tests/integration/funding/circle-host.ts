/**
 * The local host that forks testnet (harness/src/circle.rs): Circle's deployed Stellar CCTP contracts and USDC, and
 * the release Sync contracts, driven through the funding ports.
 *
 * Replaced or invented here, in the local host and process only: Circle's attester set (one test key), the source
 * chain (a signed burn is "included" when it is broadcast, with a message built from a recorded one), the attestation
 * service, and the route probe.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import type { ChainEvent } from "../../../packages/chain-stellar/src/index.ts";
import { decodeReceiverInstance, decodeVaultIntent, type FundingPorts } from "../../../packages/funding/src/index.ts";
import { Address, generatePrivateKey, keccak256, nativeToScVal, privateKeyToAccount, scValToNative, serializeSignature, sign, xdr } from "../../../packages/funding/test/deps.ts";
import { isNonceUsedCall, STELLAR, type Hex } from "../../../plugins/cctp/src/index.ts";
import { messagesFor, sourceReceipt } from "./support.ts";

export const bytes32 = (hex: string) => nativeToScVal(Buffer.from(hex.replace(/^0x/, ""), "hex"), { type: "bytes" });
export const address = (a: string) => Address.fromString(a).toScVal();

export interface Executed { readonly fn: string; readonly contract: string; readonly ok: boolean; readonly error?: string }

export class CircleHost {
  private child: ChildProcessWithoutNullStreams;
  private waiting: ((line: string) => void)[] = [];
  private events: ChainEvent[] = [];
  private attesterKey = generatePrivateKey();
  private receipts = new Map<string, ReturnType<typeof sourceReceipt>>();
  private messages = new Map<string, { message: Hex; attestation: Hex }>();
  /** Intent data for the burn that the source chain will "include". */
  private expected: { id: string; receiver: string; amount: bigint } | null = null;
  readonly broadcasts: Hex[] = [];
  readonly executed: Executed[] = [];
  private readonly sentByKey = new Map<string, string>();
  info!: { vault: string; asset: string; member: string; recovery: string; mandateHash: string; receiverWasm: string };
  now = 0;

  constructor(binary: string, wasmDir: string, cache: string) {
    this.child = spawn(binary, [wasmDir, "circle"], { env: { ...process.env, SYNC_CCTP_CACHE: cache } });
    this.child.stderr.on("data", (d) => process.stderr.write(d));
    this.child.on("exit", () => this.waiting.splice(0).forEach((done) => done("err harness-exited")));
    createInterface({ input: this.child.stdout }).on("line", (line) => this.waiting.shift()?.(line));
  }

  private send(...parts: string[]): Promise<string[]> {
    return new Promise((resolve) => {
      this.waiting.push((line) => resolve(line.split(" ")));
      this.child.stdin.write(`${parts.join(" ")}\n`);
    });
  }

  async start() {
    const [status, vault, asset, member, recovery, mandateHash, receiverWasm] = await this.send("info");
    if (status !== "ok") throw new Error("the fork did not start");
    this.info = { vault: vault!, asset: asset!, member: member!, recovery: recovery!, mandateHash: mandateHash!, receiverWasm: receiverWasm! };
    this.now = Number((await this.send("now"))[1]);
  }

  stop() { this.child.kill(); }

  async pins(): Promise<{ ledger: number; wasm: string[] }> {
    const [, ledger, wasm] = await this.send("pins");
    return { ledger: Number(ledger), wasm: wasm!.split(",") };
  }

  /** Circle's transmitter, in this host only, now accepts signatures of one key that this process holds. */
  async replaceAttesters(): Promise<{ old: string[]; threshold: number }> {
    const [status, old, threshold] = await this.send("attester", privateKeyToAccount(this.attesterKey).address.slice(2).toLowerCase());
    if (status !== "ok") throw new Error("attesters were not replaced");
    return { old: old!.split(","), threshold: Number(threshold) };
  }

  async attest(message: Hex, key: Hex = this.attesterKey): Promise<Hex> {
    return serializeSignature(await sign({ hash: keccak256(message), privateKey: key }));
  }

  private record(encoded: string | undefined): string {
    const txHash = randomBytes(32).toString("hex"); // the host has no transactions; this id is invented
    (encoded ? encoded.split(";") : []).forEach((text, n) => {
      const [contract, topics, value] = text.split("|") as [string, string, string];
      const list = topics.split(",");
      this.events.push({ eventId: `LOCAL-${txHash}-${n}`, contract: String(scValToNative(xdr.ScVal.fromXdr(contract, "base64"))), ledger: 1000, txHash,
        kind: String(scValToNative(xdr.ScVal.fromXdr(list[0]!, "base64"))), body: { topics: list, value } });
    });
    return txHash;
  }

  /** `open` sends the call with no authorization at all, as a relayer does; otherwise authorization is mocked. */
  async invoke(contract: string, fn: string, args: xdr.ScVal[] = [], open = false) {
    const [status, value, events] = await this.send(...(open ? ["open"] : ["invoke"]), contract, fn, ...args.map((a) => a.toXdr("base64")));
    if (status !== "ok") return { ok: false as const, error: value! };
    return { ok: true as const, value: scValToNative(xdr.ScVal.fromXdr(value!, "base64")) as unknown, txHash: this.record(events) };
  }

  async read(contract: string, fn: string, args: xdr.ScVal[] = []): Promise<unknown> {
    const r = await this.invoke(contract, fn, args);
    if (!r.ok) throw new Error(`${fn} failed: ${r.error}`);
    return r.value;
  }

  async newAddress(): Promise<string> { return (await this.send("address"))[1]!; }
  async deploy(at: string, intentId: string) {
    if ((await this.send("receiver", at, intentId))[0] !== "ok") throw new Error("receiver not deployed");
  }

  isNonceUsed = async (nonce: string): Promise<boolean> => {
    const call = isNonceUsedCall(nonce);
    return (await this.read(call.contract, call.fn, call.args)) === true;
  };

  events_of = (contracts: string[]) => this.events.filter((e) => contracts.includes(e.contract));
  eventsIn = (txHash: string) => this.events.filter((e) => e.txHash === txHash);

  expectBurn(intent: { id: string; receiver: string | null; amount: bigint }) {
    this.expected = { id: intent.id, receiver: intent.receiver!, amount: intent.amount };
  }

  /** The source chain includes identical bytes once, however often they are sent. */
  async land(raw: Hex): Promise<{ message: Hex; attestation: Hex; nonce: string }> {
    this.broadcasts.push(raw);
    const hash = keccak256(raw);
    const found = this.messages.get(hash);
    if (found) return { ...found, nonce: found.message.slice(2 + 24, 2 + 88) };
    const { id, receiver, amount } = this.expected!;
    const m = messagesFor(amount / 10n, receiver, id);
    this.receipts.set(hash, sourceReceipt(m.source));
    const attested = { message: m.attested, attestation: await this.attest(m.attested) };
    this.messages.set(hash, attested);
    return { ...attested, nonce: m.nonce };
  }

  ports(): FundingPorts {
    return {
      receiverWasmHash: this.info.receiverWasm,
      now: () => this.now,
      route: async () => ({ enabled: true, failures: [] }),
      attestations: { poll: async (_d, tx) => (this.messages.has(tx) ? { status: "complete", messages: [this.messages.get(tx)!] } : { status: "pending" }) },
      source: { receipt: async (h) => this.receipts.get(h) ?? null, broadcast: async (raw) => { await this.land(raw); } },
      stellar: {
        isNonceUsed: this.isNonceUsed,
        receiverConfig: async (r) => {
          const [, instance] = await this.send("instance", r);
          return instance === "-" ? null : decodeReceiverInstance(xdr.ScVal.fromXdr(instance!, "base64"));
        },
        vaultIntent: async (v, id) => decodeVaultIntent(await this.read(v, "intent", [bytes32(id)])),
        intentLive: async (v, id) => (await this.read(v, "intent_live", [bytes32(id)])) === true,
        balance: async (asset, holder) => (await this.read(asset, "balance", [address(holder)])) as bigint,
        deposited: async () => false,
        events: async (contracts) => this.events_of(contracts),
        confirmedTx: async (key) => this.sentByKey.get(key) ?? null,
        // A send is never answered from memory: every one reaches the contracts, so only they can refuse a repeat.
        execute: async (action) => {
          if (action.fn === "mint_and_forward" && action.contract !== STELLAR.forwarder) throw new Error("not Circle's forwarder");
          const r = await this.invoke(action.contract, action.fn, action.args, true);
          this.executed.push({ fn: action.fn, contract: action.contract, ok: r.ok, ...(r.ok ? {} : { error: r.error }) });
          if (r.ok) this.sentByKey.set(action.actionKey, r.txHash);
          return r.ok ? { state: "CONFIRMED", txHash: r.txHash } : { state: "FAILED", txHash: null };
        },
      },
    };
  }
}
