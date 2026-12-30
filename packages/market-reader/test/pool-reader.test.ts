import { Address, nativeToScVal, Networks, rpc, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  BLEND_BACKSTOP, BLEND_POOL, CIRCLE_USDC, XLM,
} from "../../../plugins/blend/src/pins.ts";
import { availableLiquidity, backstopMeetsMinimum, bTokens, dTokens, rateQuotes, utilisation, debtValue, supplyValue } from "../../../plugins/blend/src/math.ts";
import { BLEND_TESTNET_PIN } from "../src/pins.ts";
import {
  backstopOk, poolFigures, readTestnetPoolSnapshots, resolveSeriesFirstLedger, type TestnetPoolRpc,
} from "../src/pool-reader.ts";

function instanceEntry(hashHex: string) {
  return {
    val: {
      contractData: {
        val: {
          type: "scvContractInstance",
          instance: {
            executable: {
              type: "contractExecutableWasm",
              wasmHash: { toXDR: () => Buffer.from(hashHex, "hex") },
            },
            storage: [],
          },
        },
      },
    },
  } as unknown as Awaited<ReturnType<rpc.Server["getContractData"]>>;
}

const ok = (retval: xdr.ScVal, ledger = 6_441_846) =>
  ({ result: { retval }, latestLedger: ledger }) as unknown as Awaited<ReturnType<rpc.Server["simulateTransaction"]>>;

const errSim = (ledger = 6_441_846) =>
  ({ error: "Error(Contract, #1)", latestLedger: ledger }) as unknown as Awaited<ReturnType<rpc.Server["simulateTransaction"]>>;

function methodOf(tx: Parameters<rpc.Server["simulateTransaction"]>[0]): string {
  const op = tx.operations[0] as { func: { invokeContract: { functionName: { bytes: Uint8Array } } } };
  return Buffer.from(op.func.invokeContract.functionName.bytes).toString("utf8");
}

function makePoolRpc(opts: Partial<{
  passphrase: string;
  ledger: number;
  failBackstop: boolean;
  failBalance: boolean;
  poolCode: string;
  asset: string;
  status: number;
}> = {}): TestnetPoolRpc {
  const ledger = opts.ledger ?? 6_441_846;
  return {
    getNetwork: async () => ({ passphrase: opts.passphrase ?? Networks.TESTNET, protocolVersion: 30 }) as unknown as Awaited<ReturnType<rpc.Server["getNetwork"]>>,
    getHealth: async () => ({ status: "healthy", latestLedger: ledger, latestLedgerCloseTime: "1798232889" } as unknown as Awaited<ReturnType<rpc.Server["getHealth"]>>),
    getContractData: async (id) => {
      if (String(id) === BLEND_TESTNET_PIN.backstop) {
        if (opts.failBackstop) throw new Error("down");
        return instanceEntry(BLEND_TESTNET_PIN.backstopWasmHash);
      }
      return instanceEntry(opts.poolCode ?? BLEND_TESTNET_PIN.poolWasmHash);
    },
    simulateTransaction: async (tx) => {
      const m = methodOf(tx);
      if (m === "get_config") {
        return ok(xdr.ScVal.scvMap([
          new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("bstop_rate"), val: nativeToScVal(5_000_000, { type: "u32" }) }),
          new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("status"), val: nativeToScVal(opts.status ?? 0, { type: "u32" }) }),
        ]), ledger);
      }
      if (m === "pool_data") {
        if (opts.failBackstop) return errSim(ledger);
        return ok(xdr.ScVal.scvMap([
          new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("tokens"), val: nativeToScVal(500_093_810_489n, { type: "i128" }) }),
          new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("blnd"), val: nativeToScVal(4_004_980_827_464n, { type: "i128" }) }),
          new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("usdc"), val: nativeToScVal(305_410_940_750n, { type: "i128" }) }),
          new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("q4w_pct"), val: nativeToScVal(1057n, { type: "i128" }) }),
        ]), ledger);
      }
      if (m === "get_reserve") {
        const asset = opts.asset ?? String(Address.fromScVal((tx.operations[0] as unknown as { func: { invokeContract: { args: xdr.ScVal[] } } }).func.invokeContract.args[0]!));
        return ok(xdr.ScVal.scvMap([
          new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("asset"), val: nativeToScVal(Address.fromString(asset)) }),
          new xdr.ScMapEntry({
            key: xdr.ScVal.scvSymbol("config"),
            val: xdr.ScVal.scvMap([
              new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("enabled"), val: xdr.ScVal.scvBool(true) }),
              new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("index"), val: nativeToScVal(0, { type: "u32" }) }),
              new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("r_base"), val: nativeToScVal(50_000, { type: "u32" }) }),
              new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("r_one"), val: nativeToScVal(500_000, { type: "u32" }) }),
              new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("r_two"), val: nativeToScVal(1_000_000, { type: "u32" }) }),
              new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("r_three"), val: nativeToScVal(10_000_000, { type: "u32" }) }),
              new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("util"), val: nativeToScVal(9_000_000, { type: "u32" }) }),
            ]),
          }),
          new xdr.ScMapEntry({
            key: xdr.ScVal.scvSymbol("data"),
            val: xdr.ScVal.scvMap([
              new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("b_rate"), val: nativeToScVal(1_000_420_958_375n, { type: "i128" }) }),
              new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("d_rate"), val: nativeToScVal(1_002_106_229_524n, { type: "i128" }) }),
              new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("b_supply"), val: nativeToScVal(752_865_772_798n, { type: "i128" }) }),
              new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("d_supply"), val: nativeToScVal(153_660_850_195n, { type: "i128" }) }),
              new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("ir_mod"), val: nativeToScVal(1_000_000n, { type: "i128" }) }),
            ]),
          }),
        ]), ledger);
      }
      if (m === "balance") {
        if (opts.failBalance) return errSim(ledger);
        return ok(nativeToScVal(600_000_000_000n, { type: "i128" }), ledger);
      }
      throw new Error(`unexpected ${m}`);
    },
  };
}

describe("testnet pool snapshot reader", () => {
  it("refuses mainnet passphrase", async () => {
    await expect(readTestnetPoolSnapshots(makePoolRpc({ passphrase: Networks.PUBLIC }))).rejects.toThrow("TESTNET_REQUIRED");
  });

  it("is pinned to the same pool, backstop and coins as the Blend plugin", () => {
    expect(BLEND_TESTNET_PIN).toMatchObject({
      pool: BLEND_POOL.address, poolWasmHash: BLEND_POOL.wasmHash,
      backstop: BLEND_BACKSTOP.address, backstopWasmHash: BLEND_BACKSTOP.wasmHash,
    });
    expect([...BLEND_TESTNET_PIN.coins]).toEqual([XLM, CIRCLE_USDC]);
  });

  it("reads index, supplies, fill, the yearly rate and free cash", async () => {
    const [row] = await readTestnetPoolSnapshots(makePoolRpc(), { coins: [BLEND_TESTNET_PIN.coins[0]!] });
    expect(row).toMatchObject({
      network: "TEST", status: 0, enabled: true, bRate: 1_000_420_958_375n, dRate: 1_002_106_229_524n,
      utilBps: 2045, freeAtoms: 599_198_187_335n, cashAtoms: 600_000_000_000n, backstopTokens: 500_093_810_489n,
    });
    // A rate far under one hundredth of a percent must not be stored as nothing.
    expect(row!.apr7).toBeGreaterThan(0n);
  });

  it("leaves the backstop's withdrawal queue and the bad debt empty: nothing in the repo reads them", async () => {
    const [row] = await readTestnetPoolSnapshots(makePoolRpc(), { coins: [BLEND_TESTNET_PIN.coins[0]!] });
    expect([row!.backstopQ4wPct, row!.badDebtAtoms]).toEqual([null, null]);
  });

  it("5_QUANT case 29: reads nothing out of a pool whose code changed, and names the new code", async () => {
    const code = "e".repeat(64);
    const rows = await readTestnetPoolSnapshots(makePoolRpc({ poolCode: code }));
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toMatchObject({ codeHash: code, status: null, bRate: null, bSupply: null, cashAtoms: null, apr7: null, backstopTokens: null });
    }
  });

  it("takes nothing from a reserve answer about another coin, nor a status outside 0 to 6", async () => {
    const [row] = await readTestnetPoolSnapshots(
      makePoolRpc({ asset: BLEND_TESTNET_PIN.coins[1]!, status: 99 }), { coins: [BLEND_TESTNET_PIN.coins[0]!] });
    expect([row!.bRate, row!.dRate, row!.enabled, row!.utilBps, row!.status]).toEqual([null, null, null, null, null]);
  });

  it("returns NULL (never 0) when backstop or balance cannot be read", async () => {
    const [row] = await readTestnetPoolSnapshots(
      makePoolRpc({ failBackstop: true, failBalance: true }),
      { coins: [BLEND_TESTNET_PIN.coins[0]!] },
    );
    expect([row!.backstopTokens, row!.backstopBlnd, row!.backstopUsdc, row!.backstopOk, row!.cashAtoms, row!.freeAtoms])
      .toEqual([null, null, null, null, null, null]);
    // Reserve reads that DID succeed remain populated
    expect(row!.bRate).toBe(1_000_420_958_375n);
  });

  it("works out fill, rate, free cash and the backstop minimum exactly as the Blend plugin does", () => {
    const amount = fc.bigInt({ min: 0n, max: 10n ** 16n });
    const index = fc.bigInt({ min: 10n ** 12n, max: 2n * 10n ** 12n });
    const part = fc.bigInt({ min: 0n, max: 10_000_000n });
    fc.assert(fc.property(
      amount, amount, index, index, amount,
      fc.bigInt({ min: 1n, max: 9_499_999n }), part, part, part, part, fc.bigInt({ min: 0n, max: 100_000_000n }), part,
      (b, d, bRate, dRate, cash, targetUtil, rBase, rOne, rTwo, rThree, irMod, take) => {
        const liquidity = { bSupply: bTokens(b), dSupply: dTokens(d), bRate, dRate, cash };
        const curve = { targetUtil, rBase, rOne, rTwo, rThree, irMod };
        const mine = poolFigures({ bSupply: b, dSupply: d, bRate, dRate }, cash, curve, take);
        const util7 = utilisation(debtValue(dTokens(d), dRate), supplyValue(bTokens(b), bRate));
        expect(mine.utilBps).toBe(Number((util7 + 999n) / 1_000n));
        expect(mine.freeAtoms).toBe(availableLiquidity(liquidity));
        expect(mine.apr7).toBe(rateQuotes({ ...liquidity, ...curve }, take).supply.rateWad / 10n ** 11n);
        expect(backstopOk(b * 1_000n, d)).toBe(backstopMeetsMinimum(b * 1_000n, d));
      },
    ), { numRuns: 500 });
  });

  it("starts a new series after a testnet reset, and only then", () => {
    expect(resolveSeriesFirstLedger(100n, null)).toBe(100n);
    expect(resolveSeriesFirstLedger(150n, { firstLedger: 100n, lastLedger: 140n })).toBe(100n);
    // A node a few ledgers behind the last reading is not a reset.
    expect(resolveSeriesFirstLedger(137n, { firstLedger: 100n, lastLedger: 140n })).toBe(100n);
    expect(resolveSeriesFirstLedger(12n, { firstLedger: 1_000_000n, lastLedger: 6_000_000n })).toBe(12n);
  });
});
