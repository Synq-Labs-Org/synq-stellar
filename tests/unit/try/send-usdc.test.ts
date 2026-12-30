import { describe, expect, it } from "vitest";
import { StrKey } from "../../../packages/identity/test/sdk.ts";
import { PASSPHRASE, refuseOtherNetworks } from "../../../scripts/try/common.ts";
import { parseArguments, verdict } from "../../../scripts/try/send-usdc.ts";

const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 7));

describe("sending test USDC", () => {
  it("sends 20 unless told, and never more than 100", () => {
    expect(parseArguments([ACCOUNT])).toEqual({ to: ACCOUNT, atoms: 200_000_000n });
    expect(parseArguments([ACCOUNT, "100"]).atoms).toBe(1_000_000_000n);
    expect(parseArguments([ACCOUNT, "0.0000001"]).atoms).toBe(1n);
    for (const amount of ["100.0000001", "101", "0", "-1", "1e3", "1.00000001", "ten"]) {
      expect(() => parseArguments([ACCOUNT, amount]), amount).toThrow(/at most 100/);
    }
  });

  it("takes only an account address", () => {
    for (const to of ["GA5ZFB4XYSHPNP567PPB6D6Y53FRH3BC6IVGKY4YBKRJRW57YAL565OD", `${ACCOUNT.slice(0, -1)}x`, "ada"]) {
      expect(() => parseArguments([to]), to).toThrow(/not an account address/);
    }
    expect(() => parseArguments([])).toThrow(/usage/);
  });

  it("refuses any network but testnet", () => {
    expect(() => refuseOtherNetworks({ STELLAR_NETWORK_PASSPHRASE: "Public Global Stellar Network ; September 2015" })).toThrow(/testnet only/);
    expect(() => refuseOtherNetworks({ STELLAR_RPC_URL: "https://example.org" })).toThrow(/testnet only/);
    expect(() => refuseOtherNetworks({ STELLAR_NETWORK_PASSPHRASE: PASSPHRASE })).not.toThrow();
  });

  it("counts a transaction as gone only when it can no longer get in", () => {
    const sent = { maxTime: 1000 };
    const found = { status: "NOT_FOUND" as const, latestLedgerCloseTime: 999, oldestLedgerCloseTime: 0 };
    expect(verdict(sent, found)).toBe("WAIT");
    expect(verdict(sent, { ...found, latestLedgerCloseTime: 1001 })).toBe("EXPIRED");
    expect(() => verdict(sent, { ...found, latestLedgerCloseTime: 9000, oldestLedgerCloseTime: 900 })).toThrow(/reaches back/);
    expect(verdict(sent, { ...found, status: "SUCCESS" })).toBe("SUCCESS");
  });
});
