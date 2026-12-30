import { Asset, Networks } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { knownCoinById, PINNED_FEED_ADDRESSES } from "../../registry/src/known-coins.ts";
import {
  CHAINLINK_FEEDS_MAINNET, MAINNET_ASSETS, REDSTONE_FEEDS_MAINNET, REDSTONE_SEP40_MAINNET, REFLECTOR_MAINNET,
} from "../src/pins.ts";

/** Every address a price is read through, as the collector pins it, with the coins it is read for. */
function pinned(): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const add = (address: string, ...coins: string[]) => {
    const seen = out.get(address) ?? new Set<string>();
    for (const c of coins) seen.add(c);
    out.set(address, seen);
  };
  const xlm = MAINNET_ASSETS.XLM.coinId;
  const usdc = MAINNET_ASSETS.USDC.coinId;
  add(REFLECTOR_MAINNET.contractId, xlm, usdc, "bitcoin:native", "ethereum:native");
  add(REDSTONE_SEP40_MAINNET.contractId, xlm, usdc);
  for (const pin of Object.values(REDSTONE_FEEDS_MAINNET)) {
    add(pin.contractId, pin.coinId);
    if (pin.adapterId) add(pin.adapterId, pin.coinId);
  }
  for (const pin of Object.values(CHAINLINK_FEEDS_MAINNET)) {
    add(pin.proxyId, pin.coinId);
    add(pin.cacheId, pin.coinId);
    add(pin.feedId, pin.coinId);
  }
  return out;
}

describe("the pinned addresses", () => {
  it("are exactly the ones listed for the owner to compare, coin for coin", () => {
    const listed = new Map(PINNED_FEED_ADDRESSES.map((f) => [f.address, new Set(f.coins)]));
    expect(listed).toEqual(pinned());
    expect(listed.size).toBe(PINNED_FEED_ADDRESSES.length);
  });

  it("derives each asset contract from the whole issuer address, and matches the reviewed record", () => {
    expect(MAINNET_ASSETS.XLM.contract).toBe(Asset.native().contractId(Networks.PUBLIC));
    expect(MAINNET_ASSETS.USDC.contract).toBe(new Asset("USDC", MAINNET_ASSETS.USDC.issuer!).contractId(Networks.PUBLIC));
    for (const asset of Object.values(MAINNET_ASSETS)) {
      const coin = knownCoinById(asset.coinId)!;
      expect([coin.issuer, coin.contract]).toEqual([asset.issuer, asset.contract]);
    }
  });
});
