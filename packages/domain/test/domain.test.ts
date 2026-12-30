import { readFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import * as d from "../src/index.ts";

const code = (f: () => unknown) => { try { f(); } catch (e) { return (e as d.Refusal).code; } return "NO_REFUSAL"; };
const fixtures = JSON.parse(readFileSync(new URL("../../../tests/fixtures/recorded/accounting-examples.json", import.meta.url), "utf8")).examples;

describe("P05-T04 decimal conversion", () => {
  it("maps one USDC exactly across precisions", () => {
    expect(d.cctpToStellar(1_000_000n)).toBe(10_000_000n);
    expect(d.stellarToCctp(10_000_000n)).toBe(1_000_000n);
  });
  it("refuses dust, excess precision, signs, exponents and overflow", () => {
    expect(code(() => d.stellarToCctp(11n))).toBe("AMOUNT_HAS_CCTP_DUST");
    expect(code(() => d.parseDecimal("1.0000001", 6))).toBe("AMOUNT_PRECISION_UNSUPPORTED");
    for (const bad of ["-1", "01", "1.5", "1e3", "", " 1", "+1"]) expect(code(() => d.parseAtoms(bad))).toBe("AMOUNT_NOT_CANONICAL");
    expect(code(() => d.cctpToStellar(d.I128_MAX))).toBe("AMOUNT_OUT_OF_RANGE");
  });
  it("round-trips decimal text", () => {
    fc.assert(fc.property(fc.bigInt({ min: 0n, max: 10n ** 30n }), fc.integer({ min: 0, max: 18 }), (v, n) => d.parseDecimal(d.formatAtoms(v, n), n) === v));
  });
});

describe("share arithmetic mirror", () => {
  it("matches the canonical fixtures", () => {
    const [initial, late, loss] = fixtures;
    expect(d.sharesForDeposit(BigInt(initial.a_deposit), 0n, 0n)).toBe(BigInt(initial.a_shares));
    expect(d.sharesForDeposit(BigInt(late.deposit), BigInt(late.pre_nav), BigInt(late.pre_shares))).toBe(BigInt(late.new_shares));
    expect(d.assetsForShares(1_000_000_000n, BigInt(loss.nav), BigInt(loss.shares))).toBe(BigInt(loss.a_claim));
    expect(d.assetsForShares(2_000_000_000n, BigInt(loss.nav), BigInt(loss.shares))).toBe(BigInt(loss.b_claim));
  });
  it("never lets a deposit and immediate exit gain value", () => {
    const n = fc.bigInt({ min: 1n, max: 10n ** 18n });
    fc.assert(fc.property(n, n, n, (amount, nav, supply) => {
      if (amount * supply < nav) return code(() => d.sharesForDeposit(amount, nav, supply)) === "ZERO_SHARES";
      const minted = d.sharesForDeposit(amount, nav, supply);
      return d.assetsForShares(minted, nav + amount, supply + minted) <= amount;
    }), { numRuns: 5000 });
  });
  it("refuses a mint that would overflow i128 instead of wrapping", () => {
    expect(code(() => d.sharesForDeposit(10n ** 20n, 1n, 10n ** 20n))).toBe("AMOUNT_OUT_OF_RANGE");
  });
  it("refuses insolvent and unreconciled vaults", () => {
    expect(code(() => d.sharesForDeposit(1n, 0n, 5n))).toBe("VAULT_INSOLVENT");
    expect(code(() => d.sharesForDeposit(1n, 5n, 0n))).toBe("UNRECONCILED_ASSETS");
  });
});

describe("P01-T01 network separation", () => {
  it("refuses the mainnet passphrase", () => {
    const mainnet = "Public Global Stellar Network ; September 2015";
    expect(code(() => d.testnetDescriptor("https://soroban-testnet.stellar.org", mainnet))).toBe("NETWORK_MISMATCH");
    expect(code(() => d.assertSameNetwork(d.testnetDescriptor("https://soroban-testnet.stellar.org"), mainnet))).toBe("NETWORK_MISMATCH");
  });
});
