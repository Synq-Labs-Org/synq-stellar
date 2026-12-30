import { nativeToScVal, xdr } from "@stellar/stellar-sdk";
import {
  ReadFailure, assertTestnet, guarded, judge, ledgerCloseTime, simulate, verifyContract,
  type FailureStatus, type OracleRpc, type PriceResult, type ReadOptions,
} from "./core.ts";

export type { FailureStatus, OracleRpc, PriceFailure, PriceOk, PriceResult, ReadOptions } from "./core.ts";

export interface ChainlinkFeedConfig {
  readonly source: string;
  readonly proxyId: string;
  readonly proxyWasmHash: string;
  /** The proxy owner can repoint the cache, so it is part of the pinned identity. */
  readonly cacheId: string;
  readonly cacheWasmHash: string;
  /** 32-byte data_id, hex. */
  readonly feedId: string;
  /** Exactly what `description(data_id)` returns. */
  readonly pair: string;
  readonly decimals: number;
  readonly maxAgeSeconds: number;
}

// Pinned from testnet reads; see docs/preflight/oracles.json. maxAgeSeconds follows the published heartbeat of
// 86355 s: the feed writes only on a 0.5 % move or once per heartbeat.
const common = {
  source: "chainlink-testnet",
  proxyId: "CBUF6IADAWPWIDWRTHJNINKXHG2UTIQ6TU2F2HRAXWAI7OT3KJPKK6O4",
  proxyWasmHash: "b64a1ccb7b8e7be002a13b698aecfc7632870c9aa888ddefb400ed9f900f4daa",
  cacheId: "CAVLZXJDRGOS6UZ7BHYTYW7STQMZIOCUJIVRMT7JE7T5F6JIA3LPAOVW",
  cacheWasmHash: "59ccbf5a2ef2abbb6449b73448d5559549b2c20ea3f9d8d665a25d24fdc9bdbf",
  decimals: 18,
  maxAgeSeconds: 90_000,
} as const;

export const CHAINLINK_TESTNET = {
  usdcUsd: { ...common, pair: "USDC/USD", feedId: "01a80ff216000332000000000000000000000000000000000000000000000000" },
  xlmUsd: { ...common, pair: "XLM/USD", feedId: "017be2f55a000332000000000000000000000000000000000000000000000000" },
} as const satisfies Record<string, ChainlinkFeedConfig>;

/** DataFeedsProxy / DataFeedsCache contract error codes (smartcontractkit/chainlink-stellar@6fc43c2). */
const ERRORS: Readonly<Record<number, readonly [FailureStatus, string]>> = {
  50: ["MISSING", "NO_DATA_PRESENT"],
  51: ["INVALID", "INVALID_DECIMALS"],
  52: ["INVALID", "ROUNDS_TO_ZERO"],
  109: ["INVALID", "FEED_FROZEN"],
};

export function readChainlinkPrice(
  server: OracleRpc,
  config: ChainlinkFeedConfig,
  options: ReadOptions = {},
): Promise<PriceResult> {
  return guarded(config.source, config.pair, options, async (observedTime) => {
    if (!/^[0-9a-f]{64}$/.test(config.feedId)) throw new ReadFailure("INVALID", "BAD_FEED_ID");
    await assertTestnet(server);
    const storage = await verifyContract(server, config.proxyId, config.proxyWasmHash);
    // Instance key is the contracttype enum variant `Cache`, decoded as a one-element list.
    if (storage.get("Cache") !== config.cacheId) throw new ReadFailure("INVALID", "CACHE_ADDRESS_MISMATCH");
    await verifyContract(server, config.cacheId, config.cacheWasmHash);

    const id = xdr.ScVal.scvBytes(Buffer.from(config.feedId, "hex"));
    const [description, decimals] = await Promise.all(
      ["description", "decimals"].map((m) => simulate(server, config.proxyId, m, [id], ERRORS)),
    );
    if (description?.value !== config.pair) throw new ReadFailure("INVALID", "DESCRIPTION_MISMATCH");
    if (decimals?.value !== config.decimals) throw new ReadFailure("INVALID", "DECIMALS_MISMATCH");
    const closeTime = await ledgerCloseTime(server);
    const round = await simulate(
      server, config.proxyId, "latest_round", [id, nativeToScVal(config.decimals, { type: "u32" })], ERRORS,
    );
    const record = (round.value ?? {}) as { answer?: unknown; timestamp?: unknown; round_id?: unknown };
    return judge(
      { price: record.answer, timestamp: record.timestamp, roundId: record.round_id },
      {
        source: config.source, pair: config.pair, decimals: config.decimals, maxAgeSeconds: config.maxAgeSeconds,
        observedTime, closeTime, ledger: round.ledger, digest: round.digest,
      },
    );
  });
}
