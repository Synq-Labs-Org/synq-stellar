// LOCAL_UNIT: every value below is a fixture served by an in-memory fake. Nothing here is a live read.
import { Address, Networks, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { REFLECTOR_TESTNET, readReflectorPrice, type OracleRpc } from "../src/index.ts";

const config = REFLECTOR_TESTNET.externalMarkets;
const NOW = 2_000_000_000;
const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const record = (price: bigint, timestamp: number) =>
  xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: sym("price"), val: nativeToScVal(price, { type: "i128" }) }),
    new xdr.ScMapEntry({ key: sym("timestamp"), val: nativeToScVal(timestamp, { type: "u64" }) }),
  ]);

interface Fixture {
  passphrase?: string;
  wasmHash?: string;
  decimals?: number;
  last?: xdr.ScVal;
  closeTime?: number;
  error?: string;
  down?: boolean;
}

function fake(fixture: Fixture = {}): OracleRpc {
  return {
    getNetwork: async () => ({ passphrase: fixture.passphrase ?? Networks.TESTNET }),
    getLatestLedger: async () => ({ closeTime: String(fixture.closeTime ?? NOW), sequence: 1 }),
    getContractData: async () => {
      if (fixture.down) throw new Error("connect ECONNREFUSED");
      const instance = new xdr.ScContractInstance({
        executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.from(fixture.wasmHash ?? config.wasmHash, "hex")),
        storage: [],
      });
      return {
        val: xdr.LedgerEntryData.contractData(
          new xdr.ContractDataEntry({
            ext: xdr.ExtensionPoint.v0(),
            contract: new Address(config.contractId).toScAddress(),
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
      if (method === "lastprice" && fixture.error) return { error: fixture.error, latestLedger: 5 };
      const values: Record<string, xdr.ScVal> = {
        base: xdr.ScVal.scvVec([sym("Other"), sym("USD")]),
        decimals: nativeToScVal(fixture.decimals ?? 14, { type: "u32" }),
        resolution: nativeToScVal(300, { type: "u32" }),
        lastprice: fixture.last ?? record(99_972_857_793_572n, NOW - 200),
      };
      return { result: { retval: values[method] }, latestLedger: 5, transactionData: {} };
    },
  } as unknown as OracleRpc;
}

const read = (fixture?: Fixture, asset = "USDC") =>
  readReflectorPrice(fake(fixture), config, { other: asset }, { now: () => NOW });

describe("reflector adapter", () => {
  it("returns exact atoms with provenance", async () => {
    const result = await read();
    expect(result).toMatchObject({
      status: "OK", pair: "USDC/USD", atoms: "99972857793572", decimals: 14, ledger: 5,
      feedTime: NOW - 200, observedTime: NOW, ageSeconds: 200,
    });
    expect(result.status === "OK" && result.rawDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("reports STALE past max age and carries no price", async () => {
    expect((await read({ last: record(1n, NOW - 900) })).status).toBe("OK");
    const stale = await read({ last: record(1n, NOW - 901) });
    expect(stale).toMatchObject({ status: "STALE", ageSeconds: 901 });
    expect(stale).not.toHaveProperty("atoms");
  });

  it("uses the later of ledger and local time for age", async () => {
    expect(await read({ closeTime: NOW + 1000 })).toMatchObject({ status: "STALE", ageSeconds: 1200 });
    expect(await read({ closeTime: NOW - 100 })).toMatchObject({ status: "OK", ageSeconds: 200 });
    // A record newer than the ledger it was read from is inconsistent.
    expect(await read({ closeTime: NOW - 500 })).toMatchObject({ status: "INVALID", reason: "FUTURE_TIMESTAMP" });
  });

  it("refuses zero, negative and future records", async () => {
    for (const last of [record(0n, NOW), record(-1n, NOW), record(1n, NOW + 61), record(1n, 0)]) {
      expect((await read({ last })).status).toBe("INVALID");
    }
  });

  it("maps an absent record to MISSING, never zero", async () => {
    const result = await read({ last: xdr.ScVal.scvVoid() });
    expect(result).toMatchObject({ status: "MISSING", reason: "NO_PRICE" });
    expect(result).not.toHaveProperty("atoms");
  });

  it("refuses a spoofed contract, wrong network, wrong scale and the base asset", async () => {
    expect(await read({ wasmHash: "00".repeat(32) })).toMatchObject({ status: "INVALID" });
    expect(await read({ passphrase: Networks.PUBLIC })).toMatchObject({ status: "INVALID", reason: "NETWORK_MISMATCH" });
    expect(await read({ decimals: 7 })).toMatchObject({ status: "INVALID", reason: "DECIMALS_MISMATCH" });
    expect(await read({}, "USD")).toMatchObject({ status: "INVALID", reason: "BASE_ASSET_HAS_NO_FEED" });
  });

  it("types RPC and simulation failures", async () => {
    expect(await read({ down: true })).toMatchObject({ status: "MISSING" });
    expect(await read({ error: "HostError: Error(Storage, MissingValue)" })).toMatchObject({ status: "INVALID" });
  });
});
