/**
 * The server derives a receiver's address from this salt before anything is deployed. The same vector is asserted in
 * contracts/tests/tests/arrival_receiver.rs against the contract's own hashing.
 */
import { describe, expect, it } from "vitest";
import { receiverSalt } from "@sync-stellar/funding";

describe("receiver salt", () => {
  it("is what the contract computes for the same configuration", () => {
    const salt = receiverSalt({
      asset: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA", recipient: "GB5R7SUDSGDIT65CKYECCE4RZFOHW2H55K534GVGBX6KPQAHSQJB4BHM",
      claimId: "ab".repeat(32), minAmount: 9_000_000n, maxAmount: 10_000_000n,
      recovery: "CCEWWBSY2Y2EJMKJR25HRXIX7JVNVA77TB66F56F5MILGYUJZFPRYIAM", expiresAt: 1_900_000_000,
    });
    expect(salt.toString("hex")).toBe("9f52cf9ad74733262e726e82374d42d77765a2c84a923a5e21689db2a59d1565");
  });
});
