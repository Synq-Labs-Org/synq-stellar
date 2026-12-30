import { describe, expect, it } from "vitest";
import fc from "fast-check";
import * as d from "../src/index.ts";
import { assetIdSchema, moneySchema, positiveMoneySchema } from "../../schemas/src/index.ts";

const code = (run: () => unknown) => {
  try { run(); } catch (error) { return error instanceof d.Refusal ? error.code : "OTHER"; }
  return "NONE";
};
const identity: d.AssetIdentity = {
  network: "STELLAR", networkId: "a".repeat(64), epoch: "1", symbol: "USDC", kind: "STELLAR_ISSUED",
  issuer: `G${"B".repeat(55)}`, contract: `C${"D".repeat(55)}`, decimals: 7,
};
const usdc = d.defineAsset(identity);

describe("asset identity", () => {
  it("differs when the network, epoch, issuer, contract or decimals differ", () => {
    const others: d.AssetIdentity[] = [
      { ...identity, networkId: "b".repeat(64) }, { ...identity, epoch: "2" }, { ...identity, issuer: `G${"C".repeat(55)}` },
      { ...identity, contract: `C${"E".repeat(55)}` }, { ...identity, decimals: 6 },
    ];
    expect(new Set([usdc.id, ...others.map((o) => d.assetId(o))]).size).toBe(others.length + 1);
    expect(assetIdSchema.parse(usdc.id)).toBe(usdc.id);
  });

  it("refuses a ticker without an issuer, a native asset with one and a separator inside a field", () => {
    const bare = Object.fromEntries(Object.entries(identity).filter(([key]) => key !== "issuer")) as unknown as d.AssetIdentity;
    for (const bad of [bare, { ...identity, kind: "NATIVE" as const }, { ...identity, symbol: "US:DC" }, { ...identity, decimals: 7.5 }]) {
      expect(code(() => d.assetId(bad))).toBe("ASSET_UNKNOWN");
    }
  });
});

describe("money", () => {
  it("refuses numbers, floats, non-canonical strings, extra fields, other assets and overflow", () => {
    const at = (atoms: unknown) => ({ assetId: usdc.id, atoms });
    for (const bad of [5, 5.0, 1.5, 5n, "5.0", "1e3", "-1", "01", " 1", "", null, undefined]) {
      expect([bad, code(() => d.atomsOf(at(bad), usdc))]).toEqual([bad, "AMOUNT_NOT_CANONICAL"]);
      expect(moneySchema.safeParse(at(bad)).success).toBe(false);
    }
    expect(code(() => d.atomsOf(at((d.I128_MAX + 1n).toString()), usdc))).toBe("AMOUNT_OUT_OF_RANGE");
    expect(moneySchema.safeParse(at((d.I128_MAX + 1n).toString())).success).toBe(false);
    expect(code(() => d.atomsOf({ ...at("1"), decimals: 2 }, usdc))).toBe("AMOUNT_NOT_CANONICAL");
    const sixDecimals = d.defineAsset({ ...identity, decimals: 6 });
    expect(code(() => d.atomsOf(d.money(sixDecimals, 1n), usdc))).toBe("ASSET_MISMATCH");
    expect(code(() => d.positiveAtomsOf(at("0"), usdc))).toBe("ZERO_AMOUNT");
    expect(positiveMoneySchema.safeParse(at("0")).success).toBe(false);
    for (const bad of [5, 1.5]) {
      expect(code(() => d.parseAtoms(bad as never))).toBe("AMOUNT_NOT_CANONICAL");
      expect(code(() => d.parseDecimal(bad as never, 7))).toBe("AMOUNT_NOT_CANONICAL");
      expect(code(() => d.checkI128(bad as never))).toBe("AMOUNT_NOT_CANONICAL");
      expect(code(() => d.money(usdc, bad as never))).toBe("AMOUNT_NOT_CANONICAL");
    }
    expect(code(() => d.moneyFromDecimal(usdc, "1.00000001"))).toBe("AMOUNT_PRECISION_UNSUPPORTED");
  });

  it("adds, subtracts and compares exactly, refusing to mix assets or leave the range", () => {
    const max = d.money(usdc, d.I128_MAX);
    const one = d.money(usdc, 1n);
    const xlm = d.money(d.defineAsset({ ...identity, symbol: "XLM", kind: "NATIVE", issuer: undefined as never }), 1n);
    expect(code(() => d.addMoney(max, one))).toBe("AMOUNT_OUT_OF_RANGE");
    expect(code(() => d.subMoney(one, max))).toBe("AMOUNT_OUT_OF_RANGE");
    for (const run of [() => d.addMoney(one, xlm), () => d.subMoney(one, xlm), () => d.compareMoney(one, xlm)]) expect(code(run)).toBe("ASSET_MISMATCH");
    fc.assert(fc.property(fc.bigInt({ min: 0n, max: d.I128_MAX / 2n }), fc.bigInt({ min: 0n, max: d.I128_MAX / 2n }), (a, b) => {
      const sum = d.addMoney(d.money(usdc, a), d.money(usdc, b));
      expect(d.atomsOf(d.subMoney(sum, d.money(usdc, b)), usdc)).toBe(a);
      expect(d.compareMoney(sum, d.money(usdc, a))).toBe(b === 0n ? 0 : 1);
      expect(d.moneyFromDecimal(usdc, d.formatMoney(sum, usdc))).toEqual(sum);
    }));
  });
});
