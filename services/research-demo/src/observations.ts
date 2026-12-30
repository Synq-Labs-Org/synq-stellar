/** Real reads of the testnet Reflector external-markets feed, packed as a replayable intelligence snapshot. */
import { createHash } from "node:crypto";
import { testnetDescriptor } from "../../../packages/domain/src/index.ts";
import { buildSnapshot, serializeSnapshot, type Observation } from "../../../packages/intelligence/src/index.ts";
import { testnetRpc } from "../../../plugins/x402/src/chain.ts";
import { REFLECTOR_TESTNET, readReflectorPrice } from "../../../plugins/oracle-reflector/src/index.ts";

export const SYMBOLS = ["BTC", "ETH", "XLM"] as const;
export const REQUIRED_IDS = SYMBOLS.map((s) => `price:${s}/USD`);

export async function observationDocument(rpcUrl = "https://soroban-testnet.stellar.org"): Promise<string> {
  const server = testnetRpc(rpcUrl);
  const feed = REFLECTOR_TESTNET.externalMarkets;
  const observations: Observation[] = [];
  for (const symbol of SYMBOLS) {
    const read = await readReflectorPrice(server, feed, { other: symbol });
    const ok = read.status === "OK";
    const ledger = read.ledger ?? (await server.getLatestLedger()).sequence;
    observations.push({
      id: `price:${symbol}/USD`, kind: "PRICE", source: feed.source, contract: feed.contractId, wasmHash: feed.wasmHash,
      unit: "USD", decimals: feed.decimals, value: ok ? BigInt(read.atoms) : null, ledger,
      observedAt: BigInt(read.observedTime), feedTime: read.feedTime === undefined ? null : BigInt(read.feedTime),
      digest: ok ? read.rawDigest : createHash("sha256").update(read.reason).digest("hex"),
      quality: ok ? "OK" : read.status,
    });
  }
  const snapshot = buildSnapshot(
    { networkId: testnetDescriptor(rpcUrl).networkId, required: REQUIRED_IDS, observations },
    { maxLedgerSpread: 20 });
  return JSON.stringify({
    schema: "sync.research.observations.v1", developerRun: true,
    snapshot: serializeSnapshot(snapshot), snapshotHash: snapshot.hash,
  });
}
