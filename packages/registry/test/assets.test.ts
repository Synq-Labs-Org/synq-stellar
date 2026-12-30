import { Asset, StrKey } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { Refusal, TESTNET_PASSPHRASE } from "../../domain/src/index.ts";
import { assetIdSchema, assetRefSchema } from "../../schemas/src/index.ts";
import { assetByCode, assetByContract, ASSETS, requireAsset, stellarAsset, USDC, XLM } from "../src/index.ts";

const refused = (run: () => unknown) => {
  try { run(); } catch (error) { return error instanceof Refusal ? error.code : "OTHER"; }
  return "NONE";
};

describe("P19-T05 asset registry", () => {
  it("holds exactly XLM and Circle's testnet USDC, each at its own asset contract", () => {
    expect(ASSETS.map((a) => [a.symbol, a.decimals])).toEqual([["XLM", 7], ["USDC", 7]]);
    for (const a of ASSETS) {
      expect(stellarAsset(a).contractId(TESTNET_PASSPHRASE)).toBe(a.contract);
      expect(assetRefSchema.parse(a)).toEqual(a);
      expect(assetIdSchema.parse(a.id)).toBe(a.id);
      expect(requireAsset(a.id)).toBe(a);
      expect(assetByContract(a.contract)).toBe(a);
    }
    expect(assetByCode("XLM", null)).toBe(XLM);
    expect(assetByCode("USDC", USDC.issuer!)).toBe(USDC);
  });

  it("refuses look-alikes: another issuer, contract, decimals, network or a bare ticker", () => {
    const issuer = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 7));
    for (const run of [
      () => assetByCode("USDC", issuer), () => assetByCode("USDC", null), () => assetByCode("XLM", issuer), () => assetByCode("usdc", USDC.issuer!),
      () => assetByContract(new Asset("USDC", issuer).contractId(TESTNET_PASSPHRASE)),
      () => assetByContract(Asset.native().contractId("Public Global Stellar Network ; September 2015")),
      () => requireAsset("USDC"), () => requireAsset(USDC.id.replace(/:7$/, ":6")), () => requireAsset(USDC.id.replace(USDC.issuer!, issuer)),
      () => requireAsset(XLM.id.replace(XLM.networkId, "0".repeat(64))),
    ]) expect(refused(run)).toBe("ASSET_UNKNOWN");
  });
});
