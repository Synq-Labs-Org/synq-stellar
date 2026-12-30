/** XLM/USD and USDC/USD from Reflector and from Chainlink, in the form the swap terms check them. */
import { frugal, type ChainClient, type Gate } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { CHAINLINK_TESTNET, readChainlinkPrice } from "@sync-stellar/oracle-chainlink";
import { readReflectorPrice, REFLECTOR_TESTNET, type PriceResult } from "@sync-stellar/oracle-reflector";
import type { PricePoint, PriceSet, SwapPrices } from "@sync-stellar/swaps";

/** `slot` is the gate of the action these prices are read for, when it reads other things at the same time. */
export interface SwapPriceSource { observe(slot?: Gate): Promise<SwapPrices> }

const CODES = { MISSING: "PRICE_MISSING", STALE: "PRICE_STALE", INVALID: "PRICE_INVALID" } as const;

function set(xlm: PriceResult, usdc: PriceResult): PriceSet {
  const point = (read: PriceResult): PricePoint => {
    if (read.status !== "OK") throw new Refusal(CODES[read.status], { source: read.source, pair: read.pair });
    return { atoms: BigInt(read.atoms), decimals: read.decimals, feedTime: BigInt(read.feedTime) };
  };
  const [a, b] = [point(xlm), point(usdc)];
  const observed = BigInt(Math.max(xlm.observedTime, usdc.observedTime));
  return { xlmUsd: a, usdcUsd: b, observedTime: observed, ledgerTime: observed };
}

export function testnetSwapPrices(client: ChainClient): SwapPriceSource {
  return {
    async observe(slot) {
      // The four reads ask the same contracts the same questions; while in flight each is asked once.
      const server = frugal(await client.rpc(), slot) as unknown as Parameters<typeof readChainlinkPrice>[0];
      const reflector = (symbol: string) => readReflectorPrice(server, REFLECTOR_TESTNET.externalMarkets, { other: symbol });
      const [a, b, c, d] = await Promise.all([
        reflector("XLM"), reflector("USDC"), readChainlinkPrice(server, CHAINLINK_TESTNET.xlmUsd), readChainlinkPrice(server, CHAINLINK_TESTNET.usdcUsd),
      ]);
      return { reflector: set(a, b), chainlink: set(c, d) };
    },
  };
}
