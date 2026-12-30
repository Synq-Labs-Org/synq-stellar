/**
 * LOCAL_UNIT. The arithmetic is held to payable.json: what the vault really got from the pinned Blend pool code in the
 * local host (contracts/tests/tests/upstream_payable.rs). The reading of it runs against a stand-in ledger.
 */
import { readFileSync } from "node:fs";
import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { createChainClient, type RpcPort } from "../../chain-stellar/src/index.ts";
import { PINNED_POOL_CODE, poolCanPay, poolPayable, readPoolFacts, type ReserveFigures } from "../src/index.ts";

type Row = Record<keyof ReserveFigures, string>;
interface Case { seed: number; status: number; totalShares: string; pools: Row[]; shares?: string; exits?: boolean; most?: string }
const CASES = JSON.parse(readFileSync(new URL("./fixtures/payable.json", import.meta.url), "utf8")) as Case[];
const figures = (row: Row): ReserveFigures => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, BigInt(v)])) as unknown as ReserveFigures;

describe("what a pool pays, against the contract", () => {
  it("lets these shares out exactly when the vault does", () => {
    const rows = CASES.filter((c) => c.exits !== undefined);
    expect(rows.length).toBeGreaterThan(100);
    const wrong = rows.filter((c) => c.pools.every((p) => poolCanPay(figures(p), BigInt(c.shares!), BigInt(c.totalShares))) !== c.exits);
    expect(wrong.map((c) => c.seed)).toEqual([]);
  });

  it("is the most the vault can take, to the atom", () => {
    const rows = CASES.filter((c) => c.most !== undefined);
    expect(rows.length).toBeGreaterThan(40);
    expect(rows.map((c) => [c.seed, String(poolPayable(figures(c.pools[0]!)))])).toEqual(rows.map((c) => [c.seed, c.most]));
  });
});

const id = (n: number) => Address.contract(Buffer.alloc(32, n)).toString();
const [VAULT, POOL, OTHER, USDC, XLM] = [id(1), id(2), id(3), id(4), id(5)];
const NOW = 1_800_000_000;

interface Pool { code: string; status: number; authorized: boolean; broken?: boolean; bTokens: bigint; rate: bigint; bSupply: bigint; dSupply: bigint; cash: bigint }
const healthy = (): Pool => ({ code: PINNED_POOL_CODE, status: 1, authorized: true, bTokens: 1_000n, rate: 1_000_000_000_000n, bSupply: 5_000n, dSupply: 0n, cash: 5_000n });

function ledger(pools: Record<string, Pool>, open = Object.keys(pools).map((pool) => ({ pool, asset: 0 }))) {
  const state = { ledger: 100, closeTime: NOW - 5, moving: false, total: 10_000n, mine: 5_000n, free: 700n, held: 700n, earmarked: 100n };
  const map = (fields: Record<string, xdr.ScVal>) =>
    xdr.ScVal.scvMap(Object.keys(fields).sort().map((k) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: fields[k]! })));
  const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });
  const u32 = (n: number) => xdr.ScVal.scvU32(n);
  const bool = (b: boolean) => xdr.ScVal.scvBool(b);
  const answer = (contract: string, fn: string, args: readonly xdr.ScVal[]): xdr.ScVal | null => {
    if (contract === VAULT && fn === "pools") return xdr.ScVal.scvVec(open.map((p) => map({ asset: u32(p.asset), pool: Address.fromString(p.pool).toScVal() })));
    if (contract === VAULT && fn === "book") {
      return map({ earmarked: xdr.ScVal.scvVec([i128(state.earmarked), i128(0n)]), free: xdr.ScVal.scvVec([i128(state.free), i128(0n)]), locked: i128(0n), total_shares: i128(state.total) });
    }
    if (contract === VAULT && fn === "shares") return i128(state.mine);
    if (contract === VAULT && fn === "locked") return i128(0n);
    if (contract === USDC || contract === XLM) {
      const holder = Address.fromScVal(args[0]!).toString();
      if (holder === VAULT && fn === "balance") return i128(state.held);
      const of = pools[holder];
      if (fn === "authorized") return bool(of?.authorized ?? true);
      return of ? i128(of.cash) : null;
    }
    const p = pools[contract];
    if (!p || p.broken) return null;
    if (fn === "get_reserve") {
      return map({ config: map({ index: u32(1) }), data: map({ b_rate: i128(p.rate), b_supply: i128(p.bSupply), d_rate: i128(1_000_000_000_000n), d_supply: i128(p.dSupply) }) });
    }
    if (fn === "get_positions") return map({ supply: xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: u32(1), val: i128(p.bTokens) })]) });
    if (fn === "get_config") return map({ status: u32(p.status) });
    return null;
  };
  const server = {
    getNetwork: async () => ({ passphrase: "Test SDF Network ; September 2015" }),
    getLatestLedger: async () => ({ sequence: state.ledger, closeTime: String(state.closeTime) }),
    getLedgerEntries: async (key: xdr.LedgerKey) => {
      const contract = key.type === "contractData" ? Address.fromScAddress(key.contractData.contract).toString() : "";
      const code = pools[contract]?.code;
      if (!code) return { latestLedger: state.ledger, entries: [] };
      const instance = { executable: { type: "contractExecutableWasm", wasmHash: { toXdr: () => Buffer.from(code, "hex") } }, storage: null };
      return { latestLedger: state.ledger, entries: [{ val: { type: "contractData", contractData: { val: { type: "scvContractInstance", instance } } } }] };
    },
    simulateTransaction: async (tx: { operations: { func: xdr.HostFunction }[] }) => {
      const call = (tx.operations[0]!.func as Extract<xdr.HostFunction, { type: "hostFunctionTypeInvokeContract" }>).invokeContract;
      const retval = answer(Address.fromScAddress(call.contractAddress).toString(), call.functionName.toString(), call.args);
      const latestLedger = state.moving ? state.ledger++ : state.ledger;
      const base = { _parsed: true, id: "FIXTURE", latestLedger, events: [] };
      return retval ? { ...base, minResourceFee: "1", transactionData: {}, result: { auth: [], retval } } : { ...base, error: "HostError: no" };
    },
  };
  const client = createChainClient({ rpcUrl: "https://fixture.invalid", server: server as unknown as RpcPort });
  const read = (shares: bigint | null, member: string | null = id(9)) =>
    readPoolFacts(client, { addresses: { vault: VAULT }, usdc: USDC, xlm: XLM }, { shares, member }, NOW);
  return { state, read };
}

describe("reading the pools of a group", () => {
  it("says per pool what is free, what the group has there and what these shares have in it, at one ledger", async () => {
    const found = await ledger({ [POOL]: healthy(), [OTHER]: { ...healthy(), bTokens: 3_000n, cash: 200n } }).read(5_000n);
    expect(found).toEqual({
      ledger: 100, time: NOW - 5, totalShares: 10_000n, me: { shares: 5_000n, locked: 0n }, cash: [700n, 0n], reserved: [100n, 0n],
      pools: [
        { pool: POOL, asset: 0, state: "CAN", positionAtoms: 1_000n, freeAtoms: 5_000n, partAtoms: 500n },
        { pool: OTHER, asset: 0, state: "CANNOT", positionAtoms: 3_000n, freeAtoms: 200n, partAtoms: 1_500n },
      ],
    });
  });

  it.each([
    ["runs other code", { code: "77".repeat(32) }],
    ["cannot be read", { broken: true }],
    ["has a status nobody knows", { status: 9 }],
    ["is still being set up", { status: 6 }],
    ["may not send the coin", { authorized: false }],
    ["gives a rate of nothing", { rate: 0n }],
  ])("is not known for a pool that %s, and says the others", async (_, change) => {
    const found = await ledger({ [POOL]: { ...healthy(), ...change }, [OTHER]: healthy() }).read(5_000n);
    expect(found.pools.map((p) => p.state)).toEqual(["NOT_KNOWN", "CAN"]);
    expect(found.pools[0]).toMatchObject({ positionAtoms: null, freeAtoms: null, partAtoms: null });
  });

  it.each([1, 2, 4])("is read as usual in status %i: money still comes out on ice and frozen", async (status) => {
    expect((await ledger({ [POOL]: { ...healthy(), status } }).read(5_000n)).pools[0]!.state).toBe("CAN");
  });

  it("knows nothing from a ledger more than a minute old", async () => {
    const chain = ledger({ [POOL]: healthy() });
    chain.state.closeTime = NOW - 61;
    expect((await chain.read(5_000n)).pools.map((p) => p.state)).toEqual(["NOT_KNOWN"]);
  });

  it("knows nothing when the answers are never of one ledger", async () => {
    const chain = ledger({ [POOL]: healthy() });
    chain.state.moving = true;
    const found = await chain.read(5_000n);
    expect(found).toMatchObject({ ledger: null, time: null });
    expect(found.pools.map((p) => p.state)).toEqual(["NOT_KNOWN"]);
  });

  it("lists the pools and the books with no pool answering at all", async () => {
    const found = await ledger({ [POOL]: { ...healthy(), broken: true }, [OTHER]: { ...healthy(), broken: true } }).read(5_000n);
    expect(found).toMatchObject({ ledger: 100, totalShares: 10_000n, cash: [700n, 0n], me: { shares: 5_000n, locked: 0n } });
    expect(found.pools.map((p) => [p.pool, p.state])).toEqual([[POOL, "NOT_KNOWN"], [OTHER, "NOT_KNOWN"]]);
  });

  it("counts cash as the vault does: never more than it holds, and no earmark it cannot cover", async () => {
    const chain = ledger({ [POOL]: healthy() });
    chain.state.held = 60n;
    expect(await chain.read(null)).toMatchObject({ cash: [60n, 0n], reserved: [0n, 0n] });
  });

  it("gives the amounts without judging when no shares are named", async () => {
    expect((await ledger({ [POOL]: healthy() }).read(null)).pools[0]).toMatchObject({ state: "NOT_KNOWN", positionAtoms: 1_000n, partAtoms: null });
  });

  it("knows nothing about more shares than there are", async () => {
    expect((await ledger({ [POOL]: healthy() }).read(10_001n)).pools.map((p) => p.state)).toEqual(["NOT_KNOWN"]);
  });
});
