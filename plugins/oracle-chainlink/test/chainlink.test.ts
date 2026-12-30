// LOCAL_UNIT: every value below is a fixture served by an in-memory fake. Nothing here is a live read.
import { Address, Networks, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { CHAINLINK_TESTNET, readChainlinkPrice, type OracleRpc } from "../src/index.ts";

const config = CHAINLINK_TESTNET.usdcUsd;
const NOW = 2_000_000_000;
const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const round = (answer: bigint, timestamp: number) =>
  xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: sym("answer"), val: nativeToScVal(answer, { type: "i256" }) }),
    new xdr.ScMapEntry({ key: sym("round_id"), val: nativeToScVal(98n, { type: "u64" }) }),
    new xdr.ScMapEntry({ key: sym("timestamp"), val: nativeToScVal(timestamp, { type: "u64" }) }),
  ]);

interface Fixture {
  cacheId?: string;
  proxyHash?: string;
  cacheHash?: string;
  description?: string;
  last?: xdr.ScVal;
  error?: string;
}

function fake(fixture: Fixture = {}): OracleRpc {
  return {
    getNetwork: async () => ({ passphrase: Networks.TESTNET }),
    getLatestLedger: async () => ({ closeTime: String(NOW), sequence: 1 }),
    getContractData: async (contractId: string) => {
      const isProxy = contractId === config.proxyId;
      const hex = isProxy
        ? (fixture.proxyHash ?? config.proxyWasmHash)
        : (fixture.cacheHash ?? config.cacheWasmHash);
      const instance = new xdr.ScContractInstance({
        executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.from(hex, "hex")),
        storage: isProxy
          ? [new xdr.ScMapEntry({
              key: xdr.ScVal.scvVec([sym("Cache")]),
              val: new Address(fixture.cacheId ?? config.cacheId).toScVal(),
            })]
          : [],
      });
      return {
        val: xdr.LedgerEntryData.contractData(
          new xdr.ContractDataEntry({
            ext: xdr.ExtensionPoint.v0(),
            contract: new Address(contractId).toScAddress(),
            key: xdr.ScVal.scvLedgerKeyContractInstance(),
            durability: xdr.ContractDataDurability.persistent,
            val: xdr.ScVal.scvContractInstance(instance),
          }),
        ),
      };
    },
    simulateTransaction: async (tx: { operations: unknown[] }) => {
      const op = tx.operations[0] as { func: { invokeContract: { functionName: unknown } } };
      const method = String(op.func.invokeContract.functionName);
      if (method === "latest_round" && fixture.error) return { error: fixture.error, latestLedger: 7 };
      const values: Record<string, xdr.ScVal> = {
        description: xdr.ScVal.scvString(fixture.description ?? config.pair),
        decimals: nativeToScVal(18, { type: "u32" }),
        latest_round: fixture.last ?? round(999_793_480_000_000_000n, NOW - 7_600),
      };
      return { result: { retval: values[method] }, latestLedger: 7, transactionData: {} };
    },
  } as unknown as OracleRpc;
}

const read = (fixture?: Fixture, maxAgeSeconds: number = config.maxAgeSeconds) =>
  readChainlinkPrice(fake(fixture), { ...config, maxAgeSeconds }, { now: () => NOW });

describe("chainlink adapter", () => {
  it("returns exact 18-decimal atoms with round id", async () => {
    expect(await read()).toMatchObject({
      status: "OK", pair: "USDC/USD", atoms: "999793480000000000", decimals: 18, roundId: "98",
      ledger: 7, feedTime: NOW - 7_600, ageSeconds: 7_600,
    });
  });

  it("is STALE under a 120 s limit and carries no price", async () => {
    const result = await read({}, 120);
    expect(result).toMatchObject({ status: "STALE", ageSeconds: 7_600 });
    expect(result).not.toHaveProperty("atoms");
  });

  it("refuses zero and negative answers", async () => {
    for (const last of [round(0n, NOW), round(-5n, NOW)]) {
      expect(await read({ last })).toMatchObject({ status: "INVALID", reason: "NON_POSITIVE_PRICE" });
    }
  });

  it("refuses a repointed cache, changed code and a different feed", async () => {
    const other = config.proxyId;
    expect(await read({ cacheId: other })).toMatchObject({ status: "INVALID", reason: "CACHE_ADDRESS_MISMATCH" });
    expect(await read({ proxyHash: "00".repeat(32) })).toMatchObject({ status: "INVALID" });
    expect(await read({ cacheHash: "00".repeat(32) })).toMatchObject({ status: "INVALID" });
    expect(await read({ description: "BTC/USD" })).toMatchObject({ reason: "DESCRIPTION_MISMATCH" });
  });

  it("maps contract errors to typed results", async () => {
    const error = (code: number) => ({ error: `HostError: Error(Contract, #${code})` });
    expect(await read(error(50))).toMatchObject({ status: "MISSING", reason: "NO_DATA_PRESENT" });
    expect(await read(error(109))).toMatchObject({ status: "INVALID", reason: "FEED_FROZEN" });
    expect(await read(error(999))).toMatchObject({ status: "INVALID" });
  });
});
