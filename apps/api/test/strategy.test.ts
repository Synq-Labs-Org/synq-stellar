/** LOCAL_UNIT: the chain is a fixture that answers reads from a table, or a local server that fails like an RPC does. No testnet. */
import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { Address, nativeToScVal, Networks, rpc, StrKey, xdr, type Transaction } from "@stellar/stellar-sdk";
import { createChainClient, type RpcPort } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { strategiesSchema } from "@sync-stellar/schemas";
import { afterAll, describe, expect, it, vi } from "vitest";
import { marketPort } from "../src/adapters/market.ts";
import { publicError, statusOf } from "../src/errors.ts";
import { strategyPort, VENUE_CODE } from "../src/adapters/strategy.ts";
import type { MarketRead, MarketReader } from "../src/market.ts";

const id = (n: number): string => StrKey.encodeContract(Buffer.alloc(32, n));
const VAULT = id(1), ASSET = id(2), POOL = id(3), DEFINDEX = id(4), SOROSWAP = id(5), SPECTRA = id(6), STRANGER = id(7);
const RECEIPT: Record<string, string> = { [DEFINDEX]: id(14), [SOROSWAP]: id(15), [SPECTRA]: id(16), [STRANGER]: id(17) };
const SYMBOL: Record<string, string> = { [id(14)]: "dfUSDC", [id(15)]: "native", [id(16)]: "PT-USDC", [id(17)]: "ODD" };

vi.mock("@sync-stellar/ledger", async (original) => ({
  ...(await original<typeof import("@sync-stellar/ledger")>()),
  verifiedContracts: async () => ({ vault: VAULT, asset: ASSET, mandate: id(8), authority: id(9), founders: [] }),
}));

const i128 = (v: bigint) => nativeToScVal(v, { type: "i128" });
const struct = (o: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val })));
const addresses = (list: string[]) => xdr.ScVal.scvVec(list.map((a) => Address.fromString(a).toScVal()));
const bytesOf = (hex: string) => Buffer.from(hex, "hex");

interface World {
  idle: bigint; debt: bigint; pools: Record<string, { supply: bigint; collateral: bigint; debt: bigint; foreign?: boolean }>;
  venues: Record<string, { held: bigint; balance?: bigint; value: bigint | null; exitable?: bigint; code: string; maturity?: bigint }>;
  /** Added to what the contract reports and to no part of it. */
  extra?: bigint;
}

const positionsOf = (w: World) => Object.values(w.pools).reduce((a, p) => a + p.supply + p.collateral, 0n)
  + Object.values(w.venues).reduce((a, v) => a + (v.value ?? 0n), 0n) + (w.extra ?? 0n);

function chain(w: World, before: (fn: string) => void = () => {}) {
  const fail = (error: string) => ({ error, latestLedger: 100, events: [] });
  const ok = (retval: xdr.ScVal) => ({ result: { retval, auth: [] }, latestLedger: 100, transactionData: {}, events: [] });
  const server = {
    getNetwork: async () => ({ passphrase: Networks.TESTNET }),
    getLatestLedger: async () => ({ sequence: 100, closeTime: "1800000000" }),
    async simulateTransaction(tx: Transaction) {
      const func = (tx.operations[0] as unknown as { func: xdr.HostFunction }).func;
      if (func.type !== "hostFunctionTypeInvokeContract") return fail("unexpected");
      const call = func.invokeContract;
      const at = Address.fromScAddress(call.contractAddress).toString();
      const fn = call.functionName.toString();
      const arg = call.args[0] && ["scvAddress"].includes(call.args[0].type) ? Address.fromScVal(call.args[0]).toString() : "";
      before(fn);
      if (at === VAULT && fn === "valuation") {
        // A venue that cannot price makes the whole valuation fail, as in the contract.
        if (Object.values(w.venues).some((v) => v.value === null) || Object.values(w.pools).some((p) => p.foreign)) return fail("Error(Contract, #1)");
        const positions = positionsOf(w);
        return ok(struct({ idle: i128(w.idle), positions: i128(positions), debt: i128(w.debt), nav: i128(w.idle + positions - w.debt), total_shares: i128(1n), reserved_exits: i128(0n), ledger: nativeToScVal(100, { type: "u32" }) }));
      }
      if (at === VAULT && fn === "position") {
        const p = w.pools[arg]!;
        return ok(struct({ supply: i128(p.supply), collateral: i128(p.collateral), debt: i128(p.debt), foreign_debt: xdr.ScVal.scvBool(!!p.foreign), empty: xdr.ScVal.scvBool(false), has_debt: xdr.ScVal.scvBool(p.debt > 0n) }));
      }
      if (at === VAULT && fn === "venue_position") return ok(struct({ receipt: Address.fromString(RECEIPT[arg]!).toScVal(), held: i128(w.venues[arg]!.held) }));
      const venue = w.venues[at];
      if (venue && fn === "value") {
        const n = BigInt(scValBig(call.args[0]!));
        if (venue.value === null) return fail("Error(Contract, #6)");
        const backed = venue.balance !== undefined && venue.balance < venue.held ? venue.balance : venue.held;
        return ok(i128(n === backed ? venue.value : venue.value * n / backed));
      }
      if (venue && fn === "max_exit") return ok(i128(venue.exitable ?? BigInt(scValBig(call.args[0]!))));
      if (venue && fn === "params") return ok(struct({ maturity: nativeToScVal(venue.maturity ?? 0n, { type: "u64" }) }));
      if (fn === "symbol") return ok(nativeToScVal(SYMBOL[at]!));
      if (fn === "decimals") return ok(nativeToScVal(7, { type: "u32" }));
      if (fn === "balance") {
        const holder = Object.entries(RECEIPT).find(([v, r]) => r === at && w.venues[v]);
        if (holder) return ok(i128(w.venues[holder[0]]!.balance ?? w.venues[holder[0]]!.held));
        return ok(i128(1_000_000_000n));
      }
      return fail(`unknown ${fn}`);
    },
    async getLedgerEntries(key: xdr.LedgerKey) {
      before("getLedgerEntries");
      if (key.type !== "contractData") return { latestLedger: 100, entries: [] };
      const at = Address.fromScAddress(key.contractData.contract).toString();
      const k = key.contractData.key;
      const val = (v: unknown) => ({ latestLedger: 100, entries: [{ key, val: { type: "contractData", contractData: { val: v } } }] });
      if (k.type === "scvLedgerKeyContractInstance") {
        const code = w.venues[at]?.code;
        return code ? val({ type: "scvContractInstance", instance: { executable: { type: "contractExecutableWasm", wasmHash: { toXdr: () => bytesOf(code) } }, storage: null } }) : { latestLedger: 100, entries: [] };
      }
      const name = (xdr.ScVal.scvVec(k.type === "scvVec" ? k.vec : []) && k.type === "scvVec" ? k.vec![0]! : k);
      const text = name.type === "scvSymbol" ? name.sym.toString() : "";
      if (text === "Pools") return val(addresses(Object.keys(w.pools)));
      if (text === "List") return val(addresses(Object.keys(w.venues)));
      if (text === "Idle") return val(i128(w.idle));
      return { latestLedger: 100, entries: [] };
    },
  };
  return createChainClient({ rpcUrl: "http://localhost:1", server: server as unknown as RpcPort });
}
const scValBig = (v: xdr.ScVal): bigint => {
  if (v.type !== "scvI128") throw new Error("not i128");
  return (BigInt(v.i128.hi.toString()) << 64n) + BigInt(v.i128.lo.toString());
};

const RATE_WAD = 30_000_000_000_000n; // 0.003% a year
function marketRead(o: { ledgers?: [number, number] } = {}): MarketRead {
  const [a, b] = o.ledgers ?? [100, 100];
  const at = BigInt(Math.floor(Date.now() / 1000));
  const seen = { wasmHash: "ab".repeat(32), observedAt: at, feedTime: null, digest: "cd".repeat(32), quality: "OK" as const };
  return {
    required: ["rate:blend:usdc"],
    observations: [
      { id: "rate:blend:usdc", kind: "RATE", source: "blend", contract: POOL, unit: "apr", decimals: 18, value: RATE_WAD, ledger: a, ...seen },
      { id: "status:blend-pool", kind: "STATUS", source: "blend", contract: POOL, unit: "open", decimals: 0, value: 1n, ledger: b, ...seen },
    ],
    guards: () => [],
    rates: [{ pool: POOL, quote: { id: "blend-usdc", type: "APR", rateWad: RATE_WAD, basisSecs: 31_536_000n, compounding: { mode: "SIMPLE" }, fees: { entryBps: 0, exitBps: 0, performanceBps: 0 } } }],
  };
}
const reader = (read: MarketReader["read"] = async () => marketRead()): MarketReader => ({ evidence: "LOCAL_UNIT", developerDeployed: [], pools: async () => [], read });
const db = { query: async () => ({ rowCount: 1, rows: [] }) } as never;
const USER = "00000000-0000-4000-8000-000000000001", GROUP = "00000000-0000-4000-8000-000000000002";
const pins = {} as never;

const strategies = (w: World, market = reader(), before?: (fn: string) => void) =>
  strategyPort({ pool: db, client: chain(w, before), pins, market }).strategies(USER, GROUP);
const snapshot = (market: MarketReader) => marketPort({ pool: db, client: chain(base()), pins, market }).snapshot(USER, GROUP);

const base = (): World => ({ idle: 500n, debt: 0n, pools: { [POOL]: { supply: 1_000n, collateral: 0n, debt: 0n } }, venues: {} });
const full = (): World => ({
  idle: 500n, debt: 300n,
  pools: { [POOL]: { supply: 1_000n, collateral: 200n, debt: 300n } },
  venues: {
    [DEFINDEX]: { held: 90n, value: 100n, code: VENUE_CODE.defindex },
    [SOROSWAP]: { held: 80n, value: 70n, exitable: 40n, code: VENUE_CODE.soroswap },
    [SPECTRA]: { held: 60n, value: 50n, code: VENUE_CODE.spectra, maturity: 1_900_000_000n },
  },
});

describe("what a group holds", () => {
  it("describes debt and venue positions and totals what the vault values", async () => {
    const out = strategiesSchema.parse(await strategies(full()));
    expect(out).toMatchObject({ idleAtoms: "500", totalAtoms: "1620", debtAtoms: "300", withdrawalsBlocked: false });
    expect(out.debts).toEqual([{ contract: POOL, amountAtoms: "300", otherAsset: false }]);
    const by = Object.fromEntries(out.holdings.map((h) => [h.contract, h]));
    expect(by[POOL]).toMatchObject({ name: "Blend lending pool", kind: "VARIABLE", valueAtoms: "1200", rateBps: 0.3 });
    expect(by[DEFINDEX]).toMatchObject({ name: "DeFindex vault", kind: "VARIABLE", valueAtoms: "100", receipt: { symbol: "dfUSDC" }, developerLiquidity: true });
    expect(by[SOROSWAP]).toMatchObject({ kind: "SPOT", valueAtoms: "70", exitNowAtoms: "35", receipt: { symbol: "XLM" }, developerLiquidity: true });
    expect(by[SPECTRA]).toMatchObject({ kind: "FIXED", valueAtoms: "50", maturity: 1_900_000_000, developerLiquidity: true });
    // Debt is owed, never held.
    expect(out.holdings.reduce((a, h) => a + BigInt(h.valueAtoms!), 0n)).toBe(1420n);
  });

  it("counts only the receipts the vault really holds", async () => {
    const w = base();
    w.venues[DEFINDEX] = { held: 90n, balance: 45n, value: 50n, code: VENUE_CODE.defindex };
    const out = await strategies(w);
    expect(out.holdings.find((h) => h.contract === DEFINDEX)?.valueAtoms).toBe("50");
    expect(out.totalAtoms).toBe("1550");
  });

  it("does not name a venue whose code is not the pinned release", async () => {
    const w = base();
    w.venues[STRANGER] = { held: 5n, value: 9n, code: "ee".repeat(32) };
    const held = (await strategies(w)).holdings.find((h) => h.contract === STRANGER)!;
    expect(held).toMatchObject({ name: "Unrecognised contract", kind: "UNKNOWN", valueAtoms: "9", receipt: { symbol: "ODD" }, developerLiquidity: false });
  });

  it("gives no total when the parts do not add up to the contract's figure", async () => {
    const out = await strategies({ ...base(), extra: 5n });
    expect(out).toMatchObject({ totalAtoms: null, idleAtoms: "500", withdrawalsBlocked: false });
    expect(out.holdings[0]?.valueAtoms).toBe("1000");
  });

  it("shows what it can read when a venue cannot price, and no total", async () => {
    const w = full();
    w.venues[SOROSWAP]!.value = null;
    const out = strategiesSchema.parse(await strategies(w));
    expect(out).toMatchObject({ totalAtoms: null, debtAtoms: null, idleAtoms: "500", withdrawalsBlocked: true, unknownExposureAtoms: null });
    expect(out.holdings.find((h) => h.contract === SOROSWAP)).toMatchObject({ valueAtoms: null, exitNowAtoms: null });
    expect(out.holdings.find((h) => h.contract === DEFINDEX)?.valueAtoms).toBe("100");
    expect(out.debts[0]?.amountAtoms).toBe("300");
  });

  it("says a debt in another asset is owed and not priced", async () => {
    const w = base();
    w.pools[POOL]!.foreign = true;
    const out = await strategies(w);
    expect(out).toMatchObject({ totalAtoms: null, debtAtoms: null, withdrawalsBlocked: true });
    expect(out.debts).toEqual([{ contract: POOL, amountAtoms: "0", otherAsset: true }]);
  });

  it("pins the venue code of the released contracts", () => {
    const readme = readFileSync(new URL("../../../contracts/README.md", import.meta.url), "utf8");
    for (const [name, hash] of Object.entries(VENUE_CODE)) expect(readme).toContain(`| sync_venue_${name}.wasm | ${readme.match(new RegExp(`sync_venue_${name}\\.wasm \\| (\\d+) \\|`))![1]} | \`${hash}\` |`);
  });
});

/** The errors the real SDK client throws, from a local server that behaves like a struggling RPC. */
const servers: Server[] = [];
afterAll(() => { for (const s of servers) { s.closeAllConnections(); s.close(); } });
async function sdkError(behave: "busy" | "broken" | "hang" | "rpc" | "refused"): Promise<unknown> {
  const http = createServer((_req, res) => {
    if (behave === "hang") return;
    if (behave === "rpc") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32603, message: "internal" } }));
    res.writeHead(behave === "busy" ? 429 : 503).end("no");
  });
  await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
  const { port } = http.address() as { port: number };
  if (behave === "refused") await new Promise((done) => http.close(done));
  else servers.push(http);
  return new rpc.Server(`http://127.0.0.1:${port}`, { allowHttp: true, timeout: 200 }).getLatestLedger().then(() => null, (e: unknown) => e);
}

describe("when a read fails", () => {
  const unavailable = expect.objectContaining({ code: "READ_UNAVAILABLE" });

  for (const kind of ["busy", "broken", "hang", "rpc", "refused"] as const) {
    it(`reads once more and then refuses, on an RPC that is ${kind}`, async () => {
      const error = await sdkError(kind);
      expect(error).not.toBeNull();
      const read = vi.fn(async (): Promise<MarketRead> => { throw error; });
      await expect(snapshot(reader(read))).rejects.toEqual(unavailable);
      expect(read).toHaveBeenCalledTimes(2);
    });
  }

  for (const [name, refusal] of [
    ["reads that straddle ledgers", new Refusal("INCOHERENT_SNAPSHOT")],
    ["a failed simulation", new Refusal("READ_FAILED")],
    ["a probe that could not be read", new Refusal("CAPABILITY_DISABLED", { reasons: "pool.admin: PROBE_FAILED" })],
  ] as const) {
    it(`refuses as unavailable for now on ${name}`, async () => {
      const read = vi.fn(async (): Promise<MarketRead> => { throw refusal; });
      await expect(snapshot(reader(read))).rejects.toEqual(unavailable);
      expect(read).toHaveBeenCalledTimes(2);
    });
  }

  it("keeps the ledger spread limit, reads once more, and answers when the second read is coherent", async () => {
    const spread = vi.fn(async () => marketRead({ ledgers: [100, 121] }));
    await expect(snapshot(reader(spread))).rejects.toEqual(unavailable);
    expect(spread).toHaveBeenCalledTimes(2);
    let n = 0;
    const once = await snapshot(reader(async () => marketRead(n++ ? {} : { ledgers: [100, 121] })));
    expect(once.rates[0]).toMatchObject({ quality: "OK", rateWad: RATE_WAD.toString() });
  });

  it("says a changed contract is not available, without reading again for a pass", async () => {
    const read = vi.fn(async (): Promise<MarketRead> => { throw new Refusal("CAPABILITY_DISABLED", { reasons: "pool: MISMATCH" }); });
    await expect(snapshot(reader(read))).rejects.toEqual(expect.objectContaining({ code: "CAPABILITY_UNAVAILABLE" }));
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("answers 503 with a public code, not 500", () => {
    const answer = publicError(new Refusal("READ_UNAVAILABLE", { cause: "RPC" }));
    expect([answer.code, statusOf(answer.code)]).toEqual(["READ_UNAVAILABLE", 503]);
  });

  it("lets a programming error surface, once", async () => {
    const read = vi.fn(async (): Promise<MarketRead> => { throw new TypeError("x is not a function"); });
    await expect(snapshot(reader(read))).rejects.toBeInstanceOf(TypeError);
    expect(read).toHaveBeenCalledTimes(1);
    await expect(strategies(base(), reader(read))).rejects.toBeInstanceOf(TypeError);
  });

  it("keeps the holdings when the rate stays unreadable, and reads the rate on a second try", async () => {
    const out = await strategies(base(), reader(async () => { throw new Refusal("INCOHERENT_SNAPSHOT"); }));
    expect(out.holdings[0]).toMatchObject({ valueAtoms: "1000", rateBps: null });
    let n = 0;
    const again = await strategies(base(), reader(async () => { if (!n++) throw new Refusal("INCOHERENT_SNAPSHOT"); return marketRead(); }));
    expect(again.holdings[0]?.rateBps).toBe(0.3);
  });

  it("reads a holding once more when the RPC drops one call", async () => {
    let n = 0;
    const busy = await sdkError("busy");
    const out = await strategies(full(), reader(), (fn) => { if (fn === "max_exit" && !n++) throw busy; });
    expect(out.totalAtoms).toBe("1620");
    expect(out.holdings.every((h) => h.exitNowAtoms !== null)).toBe(true);
  });
});
