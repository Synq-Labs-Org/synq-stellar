/** LOCAL_UNIT. What moved is read only from a vault's event that the coins' own transfers bear out; two recorded testnet answers. */
import { readFileSync } from "node:fs";
import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { testnetDescriptor } from "@sync-stellar/domain";
import { describe, expect, it } from "vitest";
import { ASSETS, EURC } from "../../registry/src/assets.ts";
import { REVIEWED_COINS } from "../../schemas/src/coins.ts";
import { coins, createPipeline, keypairAuthSigner, keypairEnvelopeSigner, movesOf, type ActionRequest, type RpcPort } from "../src/index.ts";
import { createChainClient } from "../src/client.ts";
import { addressEntry, depositScenario, FixtureRpc, fixtureContract, memoryStore } from "./fixtures.ts";

const NETWORK = testnetDescriptor("https://localhost").networkId;
const [USDC, XLM] = coins(NETWORK) as unknown as [{ contract: string; assetId: string }, { contract: string; assetId: string }];
const VAULT = fixtureContract("vault"), OTHER = fixtureContract("other"), POOL = fixtureContract("pool");
const ADA = fixtureContract("ada"), BO = fixtureContract("bo"), RECEIVER = fixtureContract("receiver");

const symbol = (s: string) => xdr.ScVal.scvSymbol(s);
const who = (a: string) => new Address(a).toScVal();
const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });
const u32 = (n: number) => xdr.ScVal.scvU32(n);
const map = (fields: Record<string, xdr.ScVal>) => xdr.ScVal.scvMap(Object.keys(fields).sort().map((k) => new xdr.ScMapEntry({ key: symbol(k), val: fields[k]! })));
const event = (contract: string, topics: xdr.ScVal[], data: xdr.ScVal) => new xdr.ContractEvent({
  ext: xdr.ExtensionPoint.v0(), contractId: Address.fromString(contract).toScAddress().value as never, type: xdr.ContractEventType.contract,
  body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({ topics, data })),
});
const transfer = (coin: { contract: string }, from: string, to: string, atoms: bigint | xdr.ScVal) =>
  event(coin.contract, [symbol("transfer"), who(from), who(to)], typeof atoms === "bigint" ? i128(atoms) : atoms);
const said = (name: string, member: string, fields: Record<string, xdr.ScVal>, contract = VAULT, more: string[] = []) =>
  event(contract, [symbol(name), who(member), ...more.map(who)], map(fields));
const deposit = (amount: bigint, contract = VAULT, payer = ADA) => said("deposit", ADA, { payer: who(payer), asset: u32(0), amount: i128(amount), shares: i128(1n) }, contract);
const read = (...events: xdr.ContractEvent[]) => movesOf([events], NETWORK);

it("reads exactly the reviewed coins, each in its own vault slot", () => {
  expect(coins(NETWORK).map((c) => [c.contract, c.slot]).sort()).toEqual(Object.values(REVIEWED_COINS).map((c) => [c.contract, c.code === "XLM" ? 1 : 0]).sort());
});
const usdc = (atoms: string) => ({ assetId: USDC.assetId, atoms });
const xlm = (atoms: string) => ({ assetId: XLM.assetId, atoms });
const one = (move: string, party: string | null, ...legs: object[]) => [{ vault: VAULT, move, party, legs }];

describe("what a transaction moved", () => {
  it("names coins exactly as the registry does", () => {
    expect(coins(ASSETS[0]!.networkId).map((c) => [c.contract, c.assetId]).sort()).toEqual([...ASSETS, EURC].map((a) => [a.contract, a.id]).sort());
  });

  it("reads each kind of event that its transfers bear out", () => {
    const cases: [xdr.ContractEvent[], object[]][] = [
      [[transfer(USDC, ADA, VAULT, 5n), deposit(5n)], one("deposit", ADA, usdc("5"))],
      [[transfer(USDC, ADA, VAULT, 5n), transfer(XLM, ADA, VAULT, 7n), said("deposit_ratio", ADA, { payer: who(ADA), usdc: i128(5n), xlm: i128(7n) })], one("deposit", ADA, usdc("5"), xlm("7"))],
      [[transfer(USDC, RECEIVER, VAULT, 5n), said("deposit_from", ADA, { receiver: who(RECEIVER), amount: i128(5n) })], one("deposit", null, usdc("5"))],
      [[transfer(USDC, ADA, VAULT, 5n), said("deposited", ADA, { amount: i128(5n), shares: i128(1n) })], one("deposit", ADA, usdc("5"))],
      // The older vault, paid in by the arrival receiver: nobody's own money left their account.
      [[transfer(USDC, RECEIVER, VAULT, 5n), said("deposited", ADA, { amount: i128(5n), shares: i128(1n) })], one("deposit", null, usdc("5"))],
      [[transfer(XLM, VAULT, ADA, 7n), said("redeem_in_kind", ADA, { usdc: i128(0n), xlm: i128(7n) })], one("take", ADA, xlm("7"))],
      [[transfer(USDC, VAULT, ADA, 5n), transfer(XLM, VAULT, ADA, 7n), said("process_redemption", ADA, { usdc: i128(5n), xlm: i128(7n) })], one("take", ADA, usdc("5"), xlm("7"))],
      [[transfer(USDC, VAULT, ADA, 5n), said("redeemed", ADA, { payout: i128(5n) })], one("take", ADA, usdc("5"))],
      [[transfer(USDC, VAULT, ADA, 5n), said("redeemed_in_kind", ADA, { base: i128(5n), receipts: xdr.ScVal.scvVec([]) })], one("take", ADA, usdc("5"))],
      // Ada signs, Bo is paid.
      [[transfer(USDC, VAULT, BO, 5n), said("pay_out_former", ADA, { usdc: i128(5n), xlm: i128(0n) }, VAULT, [BO])], one("pay_former", BO, usdc("5"))],
      [[transfer(USDC, POOL, VAULT, 5n), said("unwind_for_exit", ADA, { pool: who(POOL), asset: u32(0), received: i128(5n) })], one("free", ADA, usdc("5"))],
      [[transfer(USDC, POOL, VAULT, 5n), said("unwound", ADA, { pool: who(POOL), received: i128(5n) })], one("free", ADA, usdc("5"))],
      [[transfer(XLM, VAULT, POOL, 9n), said("execute", ADA, { action: u32(1), asset: u32(1), pool: who(POOL), amount: i128(9n), effect: i128(8n) })], one("lend", null, xlm("9"))],
      [[transfer(XLM, POOL, VAULT, 8n), said("execute", ADA, { action: u32(2), asset: u32(1), pool: who(POOL), amount: i128(9n), effect: i128(8n) })], one("unlend", null, xlm("8"))],
      [[transfer(USDC, VAULT, BO, 3n), said("execute", ADA, { action: u32(512), asset: u32(0), pool: who(BO), amount: i128(3n), effect: i128(3n) })], one("expense", null, usdc("3"))],
    ];
    for (const [events, moves] of cases) expect(read(...events)).toEqual(moves);
  });

  it("says who paid only where the money left the member's own account", () => {
    expect(read(transfer(USDC, BO, VAULT, 5n), deposit(5n, VAULT, BO))).toEqual(one("deposit", null, usdc("5")));
  });

  it("gives nothing on any doubt", () => {
    const good = transfer(USDC, ADA, VAULT, 5n);
    const cases: [string, xdr.ContractEvent[]][] = [
      ["no transfer", [deposit(5n)]],
      ["no vault event", [good]],
      ["another amount", [transfer(USDC, ADA, VAULT, 4n), deposit(5n)]],
      ["another coin", [transfer(XLM, ADA, VAULT, 5n), deposit(5n)]],
      ["a coin that only calls itself one", [event(OTHER, [symbol("transfer"), who(ADA), who(VAULT)], i128(5n)), deposit(5n)]],
      ["the wrong way", [transfer(USDC, VAULT, ADA, 5n), deposit(5n)]],
      ["the same transfer twice", [good, good, deposit(5n)]],
      ["two events of one vault", [good, deposit(5n), deposit(5n)]],
      ["a second coin into the vault that the event does not explain", [good, transfer(XLM, BO, VAULT, 1n), deposit(5n)]],
      ["a further transfer out that the event does not explain", [good, transfer(USDC, VAULT, BO, 1n), deposit(5n)]],
      ["nothing moved", [said("redeem_in_kind", ADA, { usdc: i128(0n), xlm: i128(0n) })]],
      ["a negative figure", [good, deposit(-5n)]],
      ["a figure that is text", [good, said("deposit", ADA, { payer: who(ADA), asset: u32(0), amount: symbol("5") })]],
      ["an unknown coin number", [good, said("deposit", ADA, { payer: who(ADA), asset: u32(2), amount: i128(5n) })]],
      ["no data", [good, event(VAULT, [symbol("deposit"), who(ADA)], xdr.ScVal.scvVoid())]],
      ["no topics", [good, event(VAULT, [symbol("deposit")], map({ amount: i128(5n) }))]],
      ["an unreadable transfer of a known coin", [good, transfer(USDC, ADA, VAULT, symbol("x")), deposit(5n)]],
      ["receipts handed over too", [transfer(USDC, VAULT, ADA, 5n), said("redeemed_in_kind", ADA, { base: i128(5n), receipts: xdr.ScVal.scvVec([map({ amount: i128(1n) })]) })]],
    ];
    for (const [what, events] of cases) expect([what, read(...events)]).toEqual([what, []]);
  });

  it("leaves out of a payout only what a pool's own event says it paid the vault", () => {
    const leave = said("redeem_in_kind", ADA, { usdc: i128(0n), xlm: i128(7n) });
    const paid = transfer(XLM, VAULT, ADA, 7n), back = transfer(XLM, POOL, VAULT, 2n);
    const word = (atoms: bigint, pool = POOL, coin = XLM, to = VAULT) =>
      event(pool, [symbol("withdraw"), who(coin.contract), who(to)], xdr.ScVal.scvVec([i128(atoms), i128(1n)]));
    const out = one("take", ADA, xlm("7")).map((m) => ({ ...m, pools: [POOL] }));
    expect(read(word(2n), back, paid, leave)).toEqual(out);
    expect(read(word(2n), back, paid, said("pay_out_former", BO, { usdc: i128(0n), xlm: i128(7n) }, VAULT, [ADA])))
      .toEqual(one("pay_former", ADA, xlm("7")).map((m) => ({ ...m, pools: [POOL] })));
    // Two pools at once, and one pool twice.
    expect(read(word(2n), back, word(3n, OTHER, USDC), transfer(USDC, OTHER, VAULT, 3n), paid, leave))
      .toEqual(one("take", ADA, xlm("7")).map((m) => ({ ...m, pools: [POOL, OTHER] })));
    expect(read(word(2n), word(2n), back, back, paid, leave)).toEqual(out);
    const cases: [string, xdr.ContractEvent[]][] = [
      ["a transfer from a pool that says nothing", [back]],
      ["another pool's word", [word(2n, OTHER), back]],
      ["the pool's word for another amount", [word(3n), back]],
      ["the pool's word for another coin", [word(2n, POOL, USDC), back]],
      ["a pool event without a transfer", [word(2n)]],
      ["one pool event more than transfers", [word(2n), word(2n), back]],
      ["one transfer more than pool events", [word(2n), back, back]],
      ["one of two pools silent", [word(2n), back, transfer(USDC, OTHER, VAULT, 3n)]],
      ["a pool event that does not read", [event(POOL, [symbol("withdraw"), who(XLM.contract), who(VAULT)], xdr.ScVal.scvVoid()), back]],
      ["money from the vault to a pool", [word(2n), back, transfer(XLM, VAULT, POOL, 2n)]],
    ];
    for (const [what, events] of cases) expect([what, read(...events, paid, leave)]).toEqual([what, []]);
    // A pool paying somebody else says nothing about this vault.
    expect(read(word(2n, POOL, XLM, BO), paid, leave)).toEqual(one("take", ADA, xlm("7")));
    // Outside a payout a further transfer in stays unexplained, pool event or not.
    expect(read(transfer(USDC, ADA, VAULT, 5n), deposit(5n), word(2n), back)).toEqual([]);
  });

  it("keeps each emitting contract apart, so that a stranger's event changes nothing about the vault's", () => {
    const moves = read(transfer(USDC, ADA, VAULT, 5n), deposit(5n, OTHER), deposit(5n));
    expect(moves.filter((m) => m.vault === VAULT)).toEqual(one("deposit", ADA, usdc("5")));
    expect(moves.filter((m) => m.vault === OTHER)).toEqual([]);
  });

  it("holds the whole i128 range exactly", () => {
    const most = (1n << 127n) - 1n;
    expect(read(transfer(USDC, ADA, VAULT, most), deposit(most))).toEqual(one("deposit", ADA, usdc("170141183460469231731687303715884105727")));
    expect(read(transfer(USDC, ADA, VAULT, 1n), deposit(1n))).toEqual(one("deposit", ADA, usdc("1")));
  });

  it("never throws, whatever it is handed", () => {
    const flood = Array.from({ length: 101 }, () => transfer(USDC, ADA, VAULT, 5n));
    for (const events of [undefined, null, 7, "x", {}, [null], [[null]], [[{}]], [[{ contractId: 1 }]], [flood]]) expect(movesOf(events, NETWORK)).toEqual([]);
    expect(movesOf([[deposit(5n)]], "not a network")).toEqual([]);
  });

  it("reads a recorded testnet leave while money was lent, giving what the member got and not what the pool gave back", () => {
    const kept = JSON.parse(readFileSync(new URL("./recorded/leave-with-pool-events.json", import.meta.url), "utf8")) as { contractEventsXdr: string[][] };
    const events = kept.contractEventsXdr.map((op) => op.map((e) => xdr.ContractEvent.fromXdr(e, "base64")));
    expect(movesOf(events, NETWORK)).toEqual([{
      vault: "CAKZDJQJ4Y3LBFN3XOE66ZCDA6YCMA775FSZBA7CEJWEUPIALLCGVGLT", move: "take", party: "CBOIJOSLZKM6V7VH2Z6OISDDKKSUODSQCDA6AU5G2L3PUILE3HVNFWD7",
      legs: [usdc("2000000"), xlm("1999999")], pools: ["CAPBMXIQTICKWFPWFDJWMAKBXBPJZUKLNONQH3MLPLLBKQ643CYN5PRW"],
    }]);
  });

  it("reads a recorded testnet deposit of both coins", () => {
    const kept = JSON.parse(readFileSync(new URL("./recorded/deposit-ratio-events.json", import.meta.url), "utf8")) as { contractEventsXdr: string[][] };
    const events = kept.contractEventsXdr.map((op) => op.map((e) => xdr.ContractEvent.fromXdr(e, "base64")));
    expect(movesOf(events, NETWORK)).toEqual([{
      vault: "CAKZDJQJ4Y3LBFN3XOE66ZCDA6YCMA775FSZBA7CEJWEUPIALLCGVGLT", move: "deposit", party: "CBZYCEX6GPNRPMBMYL7VM2VTM4U2ZLCHSXRTCWZKSZTANO353LRHSVY3",
      legs: [usdc("10000000"), xlm("10000000")],
    }]);
  });
});

/** The fixture node, reporting `events` for what it confirms. */
class EventRpc extends FixtureRpc {
  events: unknown = undefined;
  lookups = 0;
  override asPort(): RpcPort {
    const base = super.asPort();
    return {
      ...base,
      getTransaction: (async (hash: string) => {
        this.lookups++;
        const found = await base.getTransaction(hash);
        return found.status === "NOT_FOUND" || this.events === undefined ? found : { ...found, events: this.events };
      }) as RpcPort["getTransaction"],
    };
  }
}

function setup(events: unknown, die = false) {
  const s = depositScenario();
  const rpc = new EventRpc();
  rpc.recorded = [addressEntry(s.member.publicKey(), s.root)];
  rpc.events = events;
  const store = memoryStore();
  const make = (dies: boolean, verify = false) => createPipeline({
    client: createChainClient({ rpcUrl: "https://fixture.invalid", server: rpc.asPort() }), store,
    envelopeSigner: keypairEnvelopeSigner(s.source), authSigners: [keypairAuthSigner(s.member)], poll: { attempts: 2, intervalMs: 1 },
    ...(dies ? { checkpoint: (point) => { if (point === "after_confirm") throw new Error("died"); } } : {}),
    ...(verify ? { verifyEffect: async () => ({ ok: true, effect: { checked: true } }) } : {}),
  });
  const request: ActionRequest = {
    actionKey: "deposit-1", kind: "DEPOSIT", source: s.source.publicKey(), call: { contract: s.vault, fn: "deposit", args: s.root.args },
    auth: [{ address: s.member.publicKey(), invocation: s.root }], maxFeeStroops: 100_000n,
  };
  return { rpc, store, make, request, die };
}

describe("settling a transaction with its events", () => {
  const real = () => ({ contractEventsXdr: [[transfer(USDC, ADA, VAULT, 5n), deposit(5n)]] });
  const nothing: [string, unknown][] = [
    ["none reported", undefined], ["null", null], ["not a list", { contractEventsXdr: 7 }], ["holes", { contractEventsXdr: [[null, {}]] }],
    ["hostile", { contractEventsXdr: [[deposit((1n << 127n) - 1n), event(VAULT, [], xdr.ScVal.scvVoid())]] }],
    ["a flood", { contractEventsXdr: [Array.from({ length: 5000 }, () => deposit(5n))] }],
    ["throwing", { get contractEventsXdr(): never { throw new Error("broken"); } }],
  ];

  it("keeps what moved beside the ledger and the fee", async () => {
    const { make, request } = setup(real());
    expect(await make(false).run(request)).toMatchObject({ state: "CONFIRMED", effect: { feeCharged: "3000", moves: one("deposit", ADA, usdc("5")) } });
  });

  it.each(nothing)("settles exactly as without events: %s", async (_what, events) => {
    const { make, request } = setup(events);
    const done = await make(false).run(request);
    expect(done).toMatchObject({ state: "CONFIRMED", denialCode: null });
    expect(Object.keys(done.effect!).sort()).toEqual(["feeCharged", "ledger", "returnValue"]);
  });

  it("keeps it across a crash after confirming, and reads the same twice", async () => {
    const { store, make, request } = setup(real());
    await expect(make(true).run(request)).rejects.toThrow("died");
    const first = (await make(false).run(request));
    expect(first.effect).toMatchObject({ moves: one("deposit", ADA, usdc("5")) });
    const checked = await make(false, true).reconcileById(first.id);
    expect(checked).toMatchObject({ state: "RECONCILED", effect: { moves: one("deposit", ADA, usdc("5")), observed: { checked: true } } });
    expect(await make(false, true).reconcileById(first.id)).toEqual(checked);
    expect(await store.get(first.id)).toEqual(checked);
  });
});
