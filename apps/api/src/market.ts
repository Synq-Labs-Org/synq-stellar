/**
 * Market observations for one vault: the pinned Blend pool through plugins/blend, and two independent USDC/USD feeds.
 * A failed read is recorded with its quality and no value, so the guard refuses it. A pool that cannot be read fails
 * the whole read, unless a screen asks for what can be had (`partial`).
 */
import { createHash } from "node:crypto";
import { rpc } from "@stellar/stellar-sdk";
import type { ChainClient, DataClass } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import type { GuardConfig, Observation, RateQuote } from "@sync-stellar/intelligence";
import type { PoolIdentity } from "@sync-stellar/mandate";
import { CHAINLINK_TESTNET, readChainlinkPrice } from "@sync-stellar/oracle-chainlink";
import { readReflectorPrice, REFLECTOR_TESTNET, type PriceResult } from "@sync-stellar/oracle-reflector";
import { acceptsNewPositions, BLEND_POOL, CIRCLE_USDC, probeBlend, readSnapshot, reserveView } from "@sync-stellar/plugin-blend";
import { retried } from "./reads.ts";

export interface MarketRead {
  readonly required: readonly string[];
  readonly observations: readonly Observation[];
  /** Price guards under the caller's (the mandate's) age and deviation limits. */
  readonly guards: (limits: { maxAge: bigint; maxDevBps: number }) => GuardConfig[];
  readonly rates: readonly { pool: string; quote: RateQuote }[];
  /** A partial read only: the pool's rate when the pool was not checked. */
  readonly unread?: readonly { id: string; pool: string; quality: "MISSING" | "INVALID"; reason: string }[];
}

export interface MarketReader {
  /** The class of everything this reader returns. */
  readonly evidence: DataClass;
  /** Pools and venues this reader reads that we deployed ourselves: their rates and prices are DEVELOPER-CONTROLLED. */
  readonly developerDeployed: readonly string[];
  pools(): Promise<readonly PoolIdentity[]>;
  /** `partial` is for showing only: a decision or an approval must never ask for it. */
  read(vault: string, options?: { partial?: boolean }): Promise<MarketRead>;
}

const PRICE_ID = "price:USDC/USD";
const FEEDS = [
  { source: REFLECTOR_TESTNET.externalMarkets.source, contract: REFLECTOR_TESTNET.externalMarkets.contractId, wasmHash: REFLECTOR_TESTNET.externalMarkets.wasmHash, decimals: REFLECTOR_TESTNET.externalMarkets.decimals },
  { source: CHAINLINK_TESTNET.usdcUsd.source, contract: CHAINLINK_TESTNET.usdcUsd.proxyId, wasmHash: CHAINLINK_TESTNET.usdcUsd.proxyWasmHash, decimals: CHAINLINK_TESTNET.usdcUsd.decimals },
] as const;

export function testnetMarketReader(client: ChainClient, rpcUrl: string): MarketReader {
  const server = new rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith("http:"), timeout: 20_000 });
  return {
    evidence: client.evidence,
    // The pinned Blend pool and both feeds are their operators' own deployments.
    developerDeployed: [],
    async pools() {
      const probe = await probeBlend(client);
      if (probe.status !== "ENABLED") throw new Refusal("CAPABILITY_UNAVAILABLE", { capability: "blend" });
      return [{ protocol: "blend", pool: BLEND_POOL.address, wasmHash: BLEND_POOL.wasmHash, asset: CIRCLE_USDC }];
    },

    async read(vault, { partial = false } = {}) {
      const pool = partial
        // Retried here, since a failure caught below is no longer seen by whoever called.
        ? retried(() => readPool(vault)).catch((error: unknown) => {
          if (!(error instanceof Refusal)) throw error;
          return { failed: error.code === "CAPABILITY_UNAVAILABLE" ? "INVALID" as const : "MISSING" as const };
        })
        : readPool(vault);
      const [blend, reflector, chainlink] = await Promise.all([
        pool,
        readReflectorPrice(server, REFLECTOR_TESTNET.externalMarkets, { other: "USDC" }),
        readChainlinkPrice(server, CHAINLINK_TESTNET.usdcUsd),
      ]);
      // A feed that failed may name no ledger of its own.
      const fallback = "failed" in blend ? reflector.ledger ?? chainlink.ledger ?? (await (await client.rpc()).getLatestLedger()).sequence : blend.ledger;
      const price = (result: PriceResult, feed: (typeof FEEDS)[number]): Observation => ({
        id: PRICE_ID, kind: "PRICE", source: feed.source, contract: feed.contract, wasmHash: feed.wasmHash, unit: "USD", decimals: feed.decimals,
        ...(result.status === "OK"
          ? { value: BigInt(result.atoms), ledger: result.ledger, observedAt: BigInt(result.observedTime), feedTime: BigInt(result.feedTime), digest: result.rawDigest, quality: "OK" as const }
          : { value: null, ledger: result.ledger ?? fallback, observedAt: BigInt(result.observedTime), feedTime: result.feedTime ? BigInt(result.feedTime) : null,
            digest: createHash("sha256").update(result.reason).digest("hex"), quality: result.status }),
      });
      return {
        required: [PRICE_ID, "contract:blend-pool", "status:blend-pool", "rate:blend:usdc"],
        // A pool that was not checked has no observations, so the required ids above show as missing.
        observations: [...("failed" in blend ? [] : blend.observations), price(reflector, FEEDS[0]), price(chainlink, FEEDS[1])],
        guards: ({ maxAge, maxDevBps }) => [{
          id: PRICE_ID, unit: "USD", sources: FEEDS.map(({ source, contract, decimals }) => ({ source, contract, decimals })),
          maxAge, maxDevBps, maxFutureSkew: 60n, minSources: 2, peg: { atoms: 1n, decimals: 0, maxDevBps },
        }],
        rates: "failed" in blend ? [] : [{ pool: BLEND_POOL.address, quote: blend.quote }],
        ...("failed" in blend ? { unread: [{
          id: "blend-usdc", pool: BLEND_POOL.address, quality: blend.failed,
          reason: blend.failed === "INVALID" ? "the lending pool is not the one this app knows" : "the lending pool could not be read",
        }] } : {}),
      };
    },
  };

  async function readPool(vault: string) {
    const blend = await readSnapshot(client, vault);
    const supply = reserveView(blend.value, CIRCLE_USDC).rates.supply;
    const pool = { contract: BLEND_POOL.address, wasmHash: BLEND_POOL.wasmHash, ledger: blend.ledger, observedAt: blend.value.ledgerTime, feedTime: null, digest: blend.evidenceHash, quality: "OK" as const };
    const observations: Observation[] = [
      { id: "contract:blend-pool", kind: "CONTRACT", source: "blend", unit: "none", decimals: 0, value: null, ...pool },
      { id: "status:blend-pool", kind: "STATUS", source: "blend", unit: "open", decimals: 0, value: acceptsNewPositions(blend.value) ? 1n : 0n, ...pool },
      { id: "rate:blend:usdc", kind: "RATE", source: "blend", unit: "apr", decimals: 18, value: supply.rateWad, ...pool },
    ];
    return { ledger: blend.ledger, observations, quote: { id: "blend-usdc", ...supply, fees: { entryBps: 0, exitBps: 0, performanceBps: 0 } } satisfies RateQuote };
  }
}
