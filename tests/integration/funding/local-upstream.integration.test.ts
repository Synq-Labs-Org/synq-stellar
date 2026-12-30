/**
 * P05-T05 at LOCAL_UPSTREAM: the built mandate, group-vault and deposit-receiver Wasm from contracts/ in a local
 * Soroban host (harness/), driven by the real funding service and real Postgres.
 *
 * Upstream here: those three contracts and the host's asset contract, including their events and storage.
 * FIXTURE here: the source chain, the attestation and Circle's mint (a plain asset mint to the receiver). Auth is
 * mocked in the host. This is not testnet evidence.
 *
 * Needs `stellar contract build` output in contracts/target (or SYNC_WASM_DIR) and cargo; otherwise NOT RUN.
 */
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ChainEvent } from "../../../packages/chain-stellar/src/index.ts";
import { createFunding, decodeReceiverInstance, decodeVaultIntent, registerIntentArgs, sacTransfer, type Action, type Checkpoint, type Funding, type FundingPorts, type IntentFields } from "../../../packages/funding/src/index.ts";
import { Address, generatePrivateKey, nativeToScVal, privateKeyToAccount, scValToNative, StrKey, xdr } from "../../../packages/funding/test/deps.ts";
import type { EvmCall, Hex } from "../../../plugins/cctp/src/index.ts";
import { database, messagesFor, sourceReceipt } from "./support.ts";

const WASM_DIR = process.env.SYNC_WASM_DIR ?? fileURLToPath(new URL("../../../contracts/target/wasm32v1-none/release", import.meta.url));
const HARNESS = fileURLToPath(new URL("./harness", import.meta.url));
const TARGET = process.env.SYNC_HARNESS_TARGET_DIR ?? `${HARNESS}/target`;
const CARGO = process.env.CARGO ?? (existsSync(`${homedir()}/.cargo/bin/cargo`) ? `${homedir()}/.cargo/bin/cargo` : "cargo");
const missing = ["sync_mandate", "sync_group_vault", "sync_deposit_receiver"].filter((n) => !existsSync(`${WASM_DIR}/${n}.wasm`));
const unavailable = missing.length ? `missing wasm in ${WASM_DIR}: ${missing.join(", ")}` : spawnSync(CARGO, ["--version"]).status !== 0 ? "cargo not found" : null;
if (unavailable) console.warn(`P05-T05 LOCAL_UPSTREAM NOT RUN: ${unavailable}`);

const bytes32 = (hex: string) => nativeToScVal(Buffer.from(hex, "hex"), { type: "bytes" });
const address = (a: string) => Address.fromString(a).toScVal();
const i128 = (v: bigint) => nativeToScVal(v, { type: "i128" });

class Harness {
  private child: ChildProcessWithoutNullStreams;
  private waiting: ((line: string) => void)[] = [];
  events: ChainEvent[] = [];
  used = new Set<string>();
  receipts = new Map<string, ReturnType<typeof sourceReceipt>>();
  attestations = new Map<string, { message: Hex; attestation: Hex }>();
  private mints = new Map<string, { nonce: string; receiver: string; amount: bigint }>();
  private results = new Map<string, Awaited<ReturnType<FundingPorts["stellar"]["execute"]>>>();
  executed: string[] = [];
  broadcasts: string[] = [];
  now = 1_000_000;
  info!: { vault: string; asset: string; member: string; recovery: string; mandateHash: string; receiverWasm: string };

  constructor() {
    this.child = spawn(`${TARGET}/debug/sync-funding-harness`, [WASM_DIR]);
    this.child.stderr.on("data", (d) => process.stderr.write(d));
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
    expect(status).toBe("ok");
    this.info = { vault: vault!, asset: asset!, member: member!, recovery: recovery!, mandateHash: mandateHash!, receiverWasm: receiverWasm! };
  }

  stop() { this.child.kill(); }

  private record(encoded: string | undefined): string {
    const txHash = randomBytes(32).toString("hex"); // the host has no transactions; this id is a FIXTURE
    (encoded ? encoded.split(";") : []).forEach((text, n) => {
      const [contract, topics, value] = text.split("|") as [string, string, string];
      const list = topics.split(",");
      this.events.push({ eventId: `LOCAL-${txHash}-${n}`, contract: String(scValToNative(xdr.ScVal.fromXdr(contract, "base64"))), ledger: 1000, txHash,
        kind: String(scValToNative(xdr.ScVal.fromXdr(list[0]!, "base64"))), body: { topics: list, value } });
    });
    return txHash;
  }

  async invoke(contract: string, fn: string, args: xdr.ScVal[] = []) {
    const [status, value, events] = await this.send("invoke", contract, fn, ...args.map((a) => a.toXdr("base64")));
    if (status !== "ok") return { ok: false as const, error: value! };
    return { ok: true as const, value: scValToNative(xdr.ScVal.fromXdr(value!, "base64")) as unknown, txHash: this.record(events) };
  }

  async newAddress(): Promise<string> { return (await this.send("address"))[1]!; }
  async deploy(at: string, intentId: string) { expect((await this.send("receiver", at, intentId))[0]).toBe("ok"); }
  async mint(to: string, amount: bigint) { const [status, , events] = await this.send("mint", to, amount.toString()); expect(status).toBe("ok"); this.record(events); }
  async setTime(t: number) { this.now = t; await this.send("time", String(t)); }

  /** The FIXTURE stand-in for the forwarder; also usable as "somebody else relayed it". */
  async relay(message: string) {
    const m = this.mints.get(message)!;
    if (this.used.has(m.nonce)) return null;
    this.used.add(m.nonce);
    await this.mint(m.receiver, m.amount);
    return randomBytes(32).toString("hex");
  }

  burnLanded(sourceTx: string, intent: { id: string; receiver: string | null; amount: bigint }) {
    const m = messagesFor(intent.amount / 10n, intent.receiver!, intent.id);
    this.receipts.set(sourceTx, sourceReceipt(m.source));
    this.attestations.set(sourceTx, { message: m.attested, attestation: "0x01" });
    this.mints.set(m.attested, { nonce: m.nonce, receiver: intent.receiver!, amount: intent.amount });
    return m;
  }

  ports(): FundingPorts {
    const call = async (contract: string, fn: string, args: xdr.ScVal[]) => {
      const r = await this.invoke(contract, fn, args);
      if (!r.ok) throw new Error(`${fn} failed: ${r.error}`);
      return r.value;
    };
    return {
      receiverWasmHash: this.info.receiverWasm,
      now: () => this.now,
      route: async () => ({ enabled: true, failures: [] }),
      attestations: { poll: async (_d, tx) => (this.attestations.has(tx) ? { status: "complete", messages: [this.attestations.get(tx)!] } : { status: "pending" }) },
      source: { receipt: async (h) => this.receipts.get(h) ?? null, broadcast: async (raw) => { this.broadcasts.push(raw); } },
      stellar: {
        isNonceUsed: async (n) => this.used.has(n),
        receiverConfig: async (r) => {
          const [, instance] = await this.send("instance", r);
          return instance === "-" ? null : decodeReceiverInstance(xdr.ScVal.fromXdr(instance!, "base64"));
        },
        vaultIntent: async (v, id) => decodeVaultIntent(await call(v, "intent", [bytes32(id)])),
        intentLive: async (v, id) => (await call(v, "intent_live", [bytes32(id)])) === true,
        balance: async (asset, holder) => (await call(asset, "balance", [address(holder)])) as bigint,
        deposited: async () => false,
        events: async (contracts) => this.events.filter((e) => contracts.includes(e.contract)),
        execute: async (action: Action) => {
          const before = this.results.get(action.actionKey);
          if (before) return before;
          this.executed.push(action.fn);
          let txHash: string | null;
          if (action.fn === "mint_and_forward") {
            txHash = await this.relay(`0x${Buffer.from(scValToNative(action.args[0]!) as Uint8Array).toString("hex")}`);
          } else {
            const r = await this.invoke(action.contract, action.fn, action.args);
            txHash = r.ok ? r.txHash : null;
          }
          const result = { state: txHash ? ("CONFIRMED" as const) : ("FAILED" as const), txHash };
          this.results.set(action.actionKey, result);
          return result;
        },
      },
    };
  }
}

describe.skipIf(unavailable !== null)("P05-T05 LOCAL_UPSTREAM receiver and vault", () => {
  // A fresh host hands out the same addresses again, so each test gets its own database.
  const databases: Awaited<ReturnType<typeof database>>[] = [];
  let db: Awaited<ReturnType<typeof database>>;
  let host: Harness;
  const hosts: Harness[] = [];

  beforeAll(async () => {
    const build = spawnSync(CARGO, ["build", "--locked", "-j", "3", "--target-dir", TARGET], { cwd: HARNESS, encoding: "utf8" });
    if (build.status !== 0) throw new Error(`harness build failed:\n${build.stderr.slice(-3000)}`);
  }, 900_000);
  afterAll(async () => { await Promise.all(databases.map((d) => d.drop())); });

  async function deposit(route: "CCTP" | "REFERENCED") {
    db = await database();
    databases.push(db);
    host = new Harness();
    hosts.push(host);
    await host.start();
    const { info } = host;
    const make = (checkpoint?: (p: Checkpoint) => void) => createFunding(db.pool, host.ports(), { cctpAsset: info.asset, ...(checkpoint ? { checkpoint } : {}) });
    const funding = make();
    const receiver = await host.newAddress();
    const f: IntentFields = {
      route, networkId: "11".repeat(32), groupId: db.groupId, userId: db.userId, member: info.member, vault: info.vault, receiver,
      asset: info.asset,
      amount: 10_000_000n, mandateHash: info.mandateHash, minShares: 9_000_000n, expiresAt: host.now + 86_400, recovery: info.recovery,
      maxFee: 0n, clientKey: randomBytes(8).toString("hex"),
    };
    const { intent } = await funding.createDeposit(f);
    await host.deploy(receiver, intent.id);
    // The member registers the intent: the real vault decodes exactly the argument production code builds.
    await expect(funding.markReady(intent.id)).rejects.toThrow("RECEIVER_NOT_READY");
    expect((await host.invoke(info.vault, "register_intent", registerIntentArgs(intent))).ok).toBe(true);
    expect((await funding.markReady(intent.id)).state).toBe("READY");
    const dieAt = (point: Checkpoint) => make((p) => { if (p === point) throw new Error(`crash ${point}`); });
    return { funding, info, intent, dieAt };
  }

  /** Burn with the service's own preflight, signed by a throwaway key. */
  async function burn(t: { funding: Funding; intent: Parameters<Harness["burnLanded"]>[1] & { id: string } }) {
    const account = privateKeyToAccount(generatePrivateKey());
    await t.funding.submitBurn(t.intent.id, (call) => account.signTransaction({ ...call, type: "eip1559", nonce: 0, gas: 200_000n, maxFeePerGas: 25_000_000_000n, maxPriorityFeePerGas: 1n }));
    const sourceTx = (await t.funding.store.get(t.intent.id)).progress.sourceTx!;
    return host.burnLanded(sourceTx, t.intent);
  }

  async function onChain(t: { intent: { vault: string; member: string; receiver: string | null; asset: string } }) {
    const shares = await host.invoke(t.intent.vault, "shares", [address(t.intent.member)]);
    const balance = await host.invoke(t.intent.asset, "balance", [address(t.intent.receiver!)]);
    return { shares: shares.ok && shares.value, receiver: balance.ok && balance.value };
  }

  it("P05-T05 crashes after burn, during attestation, after mint and after finalize mint shares once", async () => {
    const t = await deposit("CCTP");
    const { id } = t.intent;
    const account = privateKeyToAccount(generatePrivateKey());
    let signed = 0;
    const signer = (call: EvmCall) => { signed++; return account.signTransaction({ ...call, type: "eip1559", nonce: 0, gas: 200_000n, maxFeePerGas: 25_000_000_000n, maxPriorityFeePerGas: 1n }); };
    await expect(t.dieAt("after_burn_persisted").submitBurn(id, signer)).rejects.toThrow("crash");
    await t.funding.submitBurn(id, signer);
    await expect(t.dieAt("after_broadcast").submitBurn(id, signer)).rejects.toThrow("crash");
    await t.funding.submitBurn(id, signer);
    expect(signed).toBe(1);
    expect(new Set(host.broadcasts).size).toBe(1);
    const { nonce } = host.burnLanded((await t.funding.store.get(id)).progress.sourceTx!, t.intent);
    const messages = async () => (await db.pool.query("SELECT nonce FROM bridge_messages WHERE intent_id = $1", [id])).rows;
    await t.funding.confirmSource(id);
    await expect(t.dieAt("after_attestation_claimed").pollAttestation(id)).rejects.toThrow("crash");
    await Promise.all([t.funding.pollAttestation(id), t.funding.pollAttestation(id)]);
    expect(await messages()).toEqual([{ nonce }]);
    await expect(t.dieAt("after_mint_sent").relayMint(id)).rejects.toThrow("crash");
    expect((await t.funding.relayMint(id)).state).toBe("DEST_CONFIRMED");
    await expect(t.dieAt("after_finalize_sent").finalize(id)).rejects.toThrow("crash");
    const done = await t.funding.finalize(id);
    expect(done).toMatchObject({ state: "CREDITED", credit: { atoms: 10_000_000n, shares: 10_000_000n } });
    expect((await t.funding.confirmCredit(id)).credit).toEqual(done.credit);
    expect(host.executed).toEqual(["mint_and_forward", "finalize"]);
    // The chain itself refuses a second credit.
    expect(await host.invoke(t.intent.receiver!, "finalize")).toEqual({ ok: false, error: "401" });
    expect(await onChain(t)).toEqual({ shares: 10_000_000n, receiver: 0n });
    // The attestation and the relay asked for again after the credit: same nonce, nothing new sent.
    await t.funding.pollAttestation(id);
    await t.funding.relayMint(id);
    expect(await messages()).toEqual([{ nonce }]);
    expect((await t.funding.store.get(id)).progress.nonce).toBe(nonce);
    expect(host.executed).toEqual(["mint_and_forward", "finalize"]);
  });

  it("P05-T05 a second delivery to a credited receiver earns no shares and goes to recovery", async () => {
    const t = await deposit("CCTP");
    await burn(t);
    await t.funding.confirmSource(t.intent.id);
    await t.funding.pollAttestation(t.intent.id);
    await t.funding.relayMint(t.intent.id);
    const credited = await t.funding.finalize(t.intent.id);
    // As if the delivery happened twice. The released receiver and vault must refuse the second credit themselves.
    await host.mint(t.intent.receiver!, t.intent.amount);
    expect(await host.invoke(t.intent.receiver!, "finalize")).toEqual({ ok: false, error: "401" });
    expect((await t.funding.finalize(t.intent.id)).credit).toEqual(credited.credit);
    expect(await onChain(t)).toEqual({ shares: 10_000_000n, receiver: 10_000_000n });
    expect((await t.funding.recover(t.intent.id)).progress.recoveredAtoms).toBe("10000000");
    expect(await onChain(t)).toEqual({ shares: 10_000_000n, receiver: 0n });
  });

  it("P05-T05 a third party relays the mint and calls finalize first", async () => {
    const t = await deposit("CCTP");
    const m = await burn(t);
    await t.funding.confirmSource(t.intent.id);
    await t.funding.pollAttestation(t.intent.id);
    await host.relay(m.attested);
    expect((await t.funding.relayMint(t.intent.id)).state).toBe("DEST_CONFIRMED");
    expect((await host.invoke(t.intent.receiver!, "finalize")).ok).toBe(true);
    expect(await t.funding.finalize(t.intent.id)).toMatchObject({ state: "CREDITED", credit: { atoms: 10_000_000n } });
    expect(host.executed).toEqual([]);
    expect(await onChain(t)).toEqual({ shares: 10_000_000n, receiver: 0n });
  });

  it("P05-T05 after expiry the funds go to the recovery address, with no shares", async () => {
    const t = await deposit("CCTP");
    await burn(t);
    await host.setTime(t.intent.expiresAt + 1);
    await t.funding.confirmSource(t.intent.id);
    await t.funding.pollAttestation(t.intent.id);
    await t.funding.relayMint(t.intent.id);
    expect((await t.funding.finalize(t.intent.id)).flags).toContain("EXPIRED_POST_BURN");
    const after = await t.funding.recover(t.intent.id);
    expect(after).toMatchObject({ credit: null, progress: { recoveredAtoms: "10000000" } });
    expect(await onChain(t)).toEqual({ shares: 0n, receiver: 0n });
    const returned = await host.invoke(t.intent.asset, "balance", [address(t.intent.recovery)]);
    expect(returned.ok && returned.value).toBe(10_000_000n);
  });

  it("a muxed transfer to the receiver is read from the host's real asset event", async () => {
    const t = await deposit("REFERENCED");
    const sender = await host.newAddress();
    await host.mint(sender, t.intent.amount);
    const payload = Buffer.alloc(40);
    payload.set(StrKey.decodeContract(t.intent.receiver!), 0);
    payload.writeBigUInt64BE(t.intent.muxId!, 32);
    const muxed = Address.muxedContract(payload).toScVal();
    const sent = await host.invoke(t.intent.asset, "transfer", [address(sender), muxed, i128(t.intent.amount)]);
    expect(sent).toMatchObject({ ok: true });
    const events = host.events.filter((e) => sent.ok && e.txHash === sent.txHash);
    expect(events.map((e) => sacTransfer(e, t.intent.asset))).toContainEqual({ from: sender, to: t.intent.receiver, amount: t.intent.amount, muxId: t.intent.muxId });
    await t.funding.observeTransfers(t.intent.asset, events);
    expect((await t.funding.store.get(t.intent.id)).state).toBe("DEST_CONFIRMED");
    expect(await t.funding.finalize(t.intent.id)).toMatchObject({ state: "CREDITED", credit: { atoms: 10_000_000n } });
  });

  afterAll(() => hosts.forEach((h) => h.stop()));
});
