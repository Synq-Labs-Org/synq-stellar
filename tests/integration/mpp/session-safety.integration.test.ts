/**
 * Purse accounting, session terms and the channel lifetime safeguard. Real research purse on real Postgres and the real
 * payer and service code over a FIXTURE chain: no network, no contract, not evidence of chain behaviour.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { createResearchPurse, TESTNET_USDC, type PurseOptions, type Quote } from "../../../packages/research-purse/src/index.ts";
import {
  CHANNEL_WASM_HASH, Keypair, NETWORK, createMeteredService, createPayer, fileStore, type Chain, type ChannelState, type ServiceQuote,
} from "../../../plugins/mpp/src/index.ts";

const PRICE = 100n;
const CAP = 10n * PRICE;
const FUNDS = 100_000n;
const funder = Keypair.random();
const recipient = Keypair.random();
const commitmentKey = Keypair.random();
const quote: ServiceQuote = {
  serviceId: "metered", origin: "http://127.0.0.1:1", path: "/v1/report", network: NETWORK, asset: TESTNET_USDC,
  recipient: recipient.publicKey(), unitPriceAtoms: PRICE, maxSessionCapAtoms: 100n * PRICE, channelWasmHash: CHANNEL_WASM_HASH,
  minRefundWaitingLedgers: 10, expiresAt: new Date(Date.now() + 3_600_000), developerRun: true,
};
const terms = { unitPriceAtoms: PRICE, channelWasmHash: CHANNEL_WASM_HASH, refundWaitingLedgers: 20 };
const purseQuote: Quote = {
  resource: `${quote.origin}${quote.path}`, method: "GET", network: NETWORK, asset: TESTNET_USDC, recipient: quote.recipient,
  amount: CAP, expiresAt: quote.expiresAt, session: terms,
};

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
let dir: string;
beforeAll(async () => { db = await temporaryDatabase(); dir = mkdtempSync(`${tmpdir()}/mpp-safety-`); }, 60_000);
afterAll(async () => { await db.drop(); rmSync(dir, { recursive: true, force: true }); }, 60_000);

let n = 0;
function purseOn(readBalance: PurseOptions["readBalance"], id = `p${++n}`) {
  return createResearchPurse({
    id, account: funder.publicKey(), pool: db.pool, asset: TESTNET_USDC, readBalance,
    grants: [{
      id: "metered", resource: purseQuote.resource, method: "GET", modes: ["MPP_SESSION"], network: NETWORK, asset: TESTNET_USDC,
      recipient: quote.recipient, maxPerCall: PRICE, expiresAt: quote.expiresAt, developerRun: true,
      session: { unitPriceAtoms: PRICE, channelWasmHash: CHANNEL_WASM_HASH, minRefundWaitingLedgers: 10, maxDeposit: 50n * PRICE },
    }],
    limits: { perCall: PRICE, perSession: 20n * PRICE, perPeriod: 1_000n * PRICE, periodSeconds: 86_400, total: 1_000n * PRICE },
  });
}
const hash = (c: string) => c.repeat(64);
let keys = 0;
const key = () => `session-key-${++keys}`;

// Shared by every fixture world: the purse database refuses a transaction hash used twice.
let count = 0;
/** FIXTURE chain: one balance for the funder and the few channel fields the code reads. */
function fixtureChain() {
  const world = { balance: FUNDS, ledger: 1_000, invoked: [] as string[], channels: new Map<string, ChannelState>(), results: new Map<string, number>(), failWait: false };
  const get = (channel: string) => {
    const state = world.channels.get(channel);
    if (!state) throw new Error("CHANNEL_MISSING_OR_ARCHIVED");
    return state;
  };
  const sent = (fn: string) => {
    const txHash = (++count).toString(16).padStart(64, "0");
    world.results.set(txHash, ++world.ledger);
    world.invoked.push(fn);
    return { txHash, ledger: world.ledger, returnValue: undefined };
  };
  const chain = {
    planChannel: () => ({ salt: Buffer.alloc(32), channel: `C-fixture-${++count}` }),
    async deployChannel(_f: Keypair, p: { capAtoms: bigint; waitingLedgers: number }, beforeSend: (h: string, u: number) => Promise<void>) {
      const channel = `C-fixture-${count}`;
      const tx = sent("deploy");
      await beforeSend(tx.txHash, world.ledger + 40);
      world.balance -= p.capAtoms;
      world.channels.set(channel, {
        wasmHash: CHANNEL_WASM_HASH, commitmentKey: commitmentKey.publicKey(), token: TESTNET_USDC, from: funder.publicKey(),
        to: recipient.publicKey(), refundWaitingPeriod: p.waitingLedgers, balance: p.capAtoms, withdrawn: 0n, deposited: p.capAtoms,
        closeEffectiveAtLedger: null, latestLedger: 0, liveUntilLedger: world.ledger + 120_960,
      });
      return tx;
    },
    async channelState(channel: string) { return { ...get(channel), latestLedger: world.ledger }; },
    async wait(txHash: string) {
      if (world.failWait) throw new Error("TX_UNCONFIRMED");
      return { txHash, ledger: world.results.get(txHash)!, returnValue: undefined };
    },
    async latestLedger() { return world.ledger; },
    async invoke(_s: Keypair, channel: string, fn: string, _args: unknown[], beforeSend?: (h: string, u: number) => Promise<void>) {
      const state = get(channel);
      const tx = sent(fn);
      await beforeSend?.(tx.txHash, world.ledger + 40);
      if (fn === "close_start") world.channels.set(channel, { ...state, closeEffectiveAtLedger: world.ledger + state.refundWaitingPeriod });
      if (fn === "refund") { world.balance += state.balance; world.channels.set(channel, { ...state, balance: 0n }); }
      return tx;
    },
  };
  return { world, chain: chain as unknown as Chain };
}

describe("an open session's deposit is counted once", () => {
  it("is held until the open is confirmed, then counted only as gone from the account", async () => {
    let onChain = FUNDS;
    const purse = purseOn(async () => onChain);
    const k = key();
    await purse.reserve({ requestKey: k, mode: "MPP_SESSION", quote: purseQuote });
    await purse.begin(k, { payment: { channel: "c" }, txHash: hash("a") });
    // Sent but unconfirmed, or a crash right here: whether or not it left, it is not spendable.
    expect((await purse.balance()).available).toBe(FUNDS - CAP);
    onChain -= CAP;
    expect((await purse.balance()).available).toBe(FUNDS - 2n * CAP);
    await expect(purse.funded(k, { txHash: hash("b"), ledger: 5 })).rejects.toMatchObject({ code: "FUNDING_NOT_ALLOWED" });
    await purse.funded(k, { txHash: hash("a"), ledger: 5 });
    await purse.funded(k, { txHash: hash("a"), ledger: 6 });
    expect(await purse.balance()).toMatchObject({ available: FUNDS - CAP, held: 0n, inChannels: CAP, totalUsed: CAP });
    await expect(purse.release(k, { kind: "FAILED_ON_CHAIN", txHash: hash("a") })).rejects.toMatchObject({ code: "RELEASE_NOT_ALLOWED" });
    onChain += CAP - PRICE;
    await purse.settle(k, { paidAtoms: PRICE, txHash: hash("c"), ledger: 9 });
    expect(await purse.balance()).toMatchObject({ available: FUNDS - PRICE, inChannels: 0n, totalUsed: PRICE });
    await purse.funded(k, { txHash: hash("a"), ledger: 5 });
  });

  it("is never overstated when the deposit confirms while the balance is being read", async () => {
    let onChain = FUNDS;
    let during: (() => Promise<void>) | null = null;
    // The read returns the pre-deposit figure; the confirmation lands before the caller gets it.
    const purse = purseOn(async () => {
      const seen = onChain;
      const run = during;
      during = null;
      await run?.();
      return seen;
    });
    const k = key();
    await purse.reserve({ requestKey: k, mode: "MPP_SESSION", quote: purseQuote });
    await purse.begin(k, { payment: {}, txHash: hash("d") });
    during = async () => { onChain -= CAP; await purse.funded(k, { txHash: hash("d"), ledger: 5 }); };
    expect((await purse.balance()).available).toBeLessThanOrEqual(FUNDS - CAP);
  });
});

describe("a session quote binds its terms and has its own cap", () => {
  const purse = () => purseOn(async () => FUNDS);
  it("refuses another unit price, wasm hash, a shorter waiting period or no terms", () => {
    const p = purse();
    expect(p.check("MPP_SESSION", purseQuote).id).toBe("metered");
    for (const session of [{ ...terms, unitPriceAtoms: PRICE + 1n }, { ...terms, unitPriceAtoms: PRICE - 1n },
      { ...terms, channelWasmHash: hash("0") }, { ...terms, refundWaitingLedgers: 9 }]) {
      expect(() => p.check("MPP_SESSION", { ...purseQuote, session })).toThrow(expect.objectContaining({ code: "QUOTE_MISMATCH" }));
    }
    const bare: Quote = { ...purseQuote };
    delete (bare as { session?: unknown }).session;
    expect(() => p.check("MPP_SESSION", bare)).toThrow(expect.objectContaining({ code: "QUOTE_MISMATCH" }));
  });

  it("caps the deposit by the session cap, not by perCall", () => {
    const p = purse();
    expect(p.check("MPP_SESSION", { ...purseQuote, amount: 20n * PRICE }).id).toBe("metered");
    expect(() => p.check("MPP_SESSION", { ...purseQuote, amount: 20n * PRICE + 1n })).toThrow(expect.objectContaining({ code: "OVER_SESSION_CAP" }));
  });

  it("keeps the terms with the key and in the receipt", async () => {
    const p = purse();
    const k = key();
    await p.reserve({ requestKey: k, mode: "MPP_SESSION", quote: purseQuote });
    await expect(p.reserve({ requestKey: k, mode: "MPP_SESSION", quote: { ...purseQuote, session: { ...terms, refundWaitingLedgers: 21 } } }))
      .rejects.toMatchObject({ code: "REQUEST_KEY_CONFLICT" });
    await p.begin(k, { payment: {} });
    expect((await p.settle(k, { paidAtoms: 0n, txHash: hash("e"), ledger: 1 })).session).toEqual(terms);
  });

  it("still reads a receipt written before the new columns", async () => {
    const p = purseOn(async () => FUNDS, "old");
    await db.pool.query(
      `INSERT INTO research_reservations (request_key, purse_id, purse_account, service_id, developer_run, mode, state, resource,
         method, network, asset, recipient, amount, quote_expires_at, quote_hash, tx_hash, paid_atoms, settled_ledger, created_at, updated_at)
       VALUES ('old-session-1','old',$1,'metered',true,'MPP_SESSION','SETTLED','r','GET','stellar:testnet','a','b',10,now(),$2,$3,5,7,now(),now())`,
      [funder.publicKey(), hash("1"), hash("2")]);
    expect(await p.receipt("old-session-1")).toMatchObject({ paidAtoms: 5n, session: null });
  });
});

describe("a channel is ended before it would be archived", () => {
  const MARGIN = 100;
  async function opened() {
    const { world, chain } = fixtureChain();
    const purse = purseOn(async () => world.balance);
    const store = `${dir}/payer-${n}.json`;
    const payer = (q = quote) => createPayer({
      quote: q, chain, purse, funder, commitmentKey, store: fileStore(store), lifetimeMarginLedgers: MARGIN,
      fetch: async () => Response.json({}),
    });
    const k = key();
    const session = await payer().open(k, CAP, 20);
    const liveUntil = world.channels.get(session.channel)!.liveUntilLedger;
    return { world, chain, purse, payer, k, channel: session.channel, liveUntil };
  }

  it("open marks the deposit as gone, and refuses a waiting period that cannot fit", async () => {
    const t = await opened();
    expect(await t.purse.balance()).toMatchObject({ available: FUNDS - CAP, inChannels: CAP });
    await expect(t.payer().open(key(), CAP, 120_960 - MARGIN)).rejects.toThrow("WAITING_PERIOD_TOO_LONG");
  });

  it("after a restart: starts the close once, waits, refunds and settles", async () => {
    const t = await opened();
    expect(await t.payer().sweep()).toEqual([{ sessionKey: t.k, action: "NONE" }]);
    t.world.ledger = t.liveUntil - MARGIN - 20;
    // The service moved since the session was opened, and the open transaction is past RPC retention.
    t.world.failWait = true;
    const later = () => t.payer({ ...quote, origin: "http://127.0.0.1:2" });
    expect(await later().sweep()).toEqual([{ sessionKey: t.k, action: "CLOSE_STARTED" }]);
    expect(await later().sweep()).toEqual([{ sessionKey: t.k, action: "WAITING" }]);
    expect(t.world.invoked.filter((f) => f === "close_start")).toHaveLength(1);
    t.world.ledger += 20;
    expect(await later().sweep()).toEqual([{ sessionKey: t.k, action: "REFUNDED" }]);
    expect(t.world.ledger).toBeLessThan(t.liveUntil);
    expect(t.world.balance).toBe(FUNDS);
    expect(await t.purse.receipt(t.k)).toMatchObject({ paidAtoms: 0n });
    expect(await later().sweep()).toEqual([]);
  });

  it("the service closes a channel near the end of its lifetime, and an unreadable one does not stop it", async () => {
    const t = await opened();
    const store = fileStore(`${dir}/service-${n}.json`);
    await store.put("service:channels", ["C-gone", t.channel]);
    await store.put(`service:session:${t.channel}`, { commitmentKey: commitmentKey.publicKey() });
    await store.put(`stellar:channel:cumulative:${t.channel}`, { amount: PRICE.toString() });
    await store.put(`service:claim:${t.channel}:${PRICE}`, { requestId: "request-1", signature: "00".repeat(64) });
    const service = createMeteredService({
      quote, chain: t.chain, rpcUrl: "https://unused.invalid", store, challengeSecret: "test-only", recipient, produce: async () => ({}),
      lifetimeMarginLedgers: MARGIN,
    });
    expect(await service.watch()).toEqual([]);
    t.world.ledger = t.liveUntil - MARGIN;
    expect(await service.watch()).toMatchObject([{ channel: t.channel, amount: PRICE }]);
    expect(t.world.invoked.at(-1)).toBe("close");
  });
});
