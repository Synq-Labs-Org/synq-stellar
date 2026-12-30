import { nativeToScVal, Networks, rpc, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  CHAINLINK_FEEDS_MAINNET, MAINNET_ASSETS, REDSTONE_FEEDS_MAINNET, REFLECTOR_MAINNET,
} from "../src/pins.ts";
import {
  readAgreedFromTwoRpcs, readChainlinkMainnet, readRedStoneFeedMainnet, readReflectorMainnet,
  type MainnetRpc,
} from "../src/reader.ts";

const CLOSE_TIME = "1798232835";
const LEDGER = 66_188_285;

function instanceEntry(wasmHashHex: string, storage: [string, xdr.ScVal][] = []) {
  return {
    val: {
      contractData: {
        val: {
          type: "scvContractInstance",
          instance: {
            executable: {
              type: "contractExecutableWasm",
              wasmHash: { toXDR: () => Buffer.from(wasmHashHex, "hex") },
            },
            storage: storage.map(([k, v]) => ({ key: xdr.ScVal.scvSymbol(k), val: v })),
          },
        },
      },
    },
  } as unknown as Awaited<ReturnType<rpc.Server["getContractData"]>>;
}

const okSim = (retval: xdr.ScVal, ledger = LEDGER) =>
  ({ result: { retval }, latestLedger: ledger }) as unknown as Awaited<ReturnType<rpc.Server["simulateTransaction"]>>;

function methodFromTx(tx: Parameters<rpc.Server["simulateTransaction"]>[0]): string {
  const op = tx.operations[0] as { func: { invokeContract: { functionName: { bytes: Uint8Array } } } };
  return Buffer.from(op.func.invokeContract.functionName.bytes).toString("utf8");
}

function makeFakeRpc(overrides: Partial<{
  passphrase: string;
  closeTime: string;
  ledger: number;
  wasmHash: string;
  decimals: number;
  price: bigint;
  timestamp: bigint;
  adapterHash: string;
  cacheAddress: string;
  cacheHash: string;
}> = {}): MainnetRpc {
  const passphrase = overrides.passphrase ?? Networks.PUBLIC;
  const closeTime = overrides.closeTime ?? CLOSE_TIME;
  const ledger = overrides.ledger ?? LEDGER;
  const price = overrides.price ?? 11_776_828_352_742n;
  const ts = overrides.timestamp ?? 1_798_232_700n;
  return {
    getNetwork: async () => ({ passphrase, protocolVersion: 30 }) as unknown as Awaited<ReturnType<rpc.Server["getNetwork"]>>,
    getHealth: async () => ({ status: "healthy", latestLedger: ledger, latestLedgerCloseTime: closeTime } as unknown as Awaited<ReturnType<rpc.Server["getHealth"]>>),
    getContractData: async (contractId) => {
      const id = String(contractId);
      if (id === REFLECTOR_MAINNET.contractId) return instanceEntry(overrides.wasmHash ?? REFLECTOR_MAINNET.wasmHash);
      if (id === CHAINLINK_FEEDS_MAINNET.XLM.proxyId) {
        return instanceEntry(overrides.wasmHash ?? CHAINLINK_FEEDS_MAINNET.XLM.proxyWasmHash, [
          ["Cache", nativeToScVal(overrides.cacheAddress ?? CHAINLINK_FEEDS_MAINNET.XLM.cacheId, { type: "address" })],
        ]);
      }
      if (id === CHAINLINK_FEEDS_MAINNET.XLM.cacheId) return instanceEntry(overrides.cacheHash ?? CHAINLINK_FEEDS_MAINNET.XLM.cacheWasmHash);
      if (id === REDSTONE_FEEDS_MAINNET.BTC.contractId) {
        return instanceEntry(overrides.wasmHash ?? REDSTONE_FEEDS_MAINNET.BTC.wasmHash, [
          ["AdapterAddress", nativeToScVal(REDSTONE_FEEDS_MAINNET.BTC.adapterId!, { type: "address" })],
        ]);
      }
      if (id === REDSTONE_FEEDS_MAINNET.BTC.adapterId) return instanceEntry(overrides.adapterHash ?? REDSTONE_FEEDS_MAINNET.BTC.adapterWasmHash!);
      throw new Error(`unexpected contract ${id}`);
    },
    simulateTransaction: async (tx) => {
      const m = methodFromTx(tx);
      if (m === "base") return okSim(xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Other"), xdr.ScVal.scvSymbol("USD")]), ledger);
      if (m === "decimals") return okSim(nativeToScVal(overrides.decimals ?? 14, { type: "u32" }), ledger);
      if (m === "resolution") return okSim(nativeToScVal(300, { type: "u32" }), ledger);
      if (m === "description") return okSim(xdr.ScVal.scvString("XLM/USD"), ledger);
      if (m === "lastprice") {
        return okSim(xdr.ScVal.scvMap([
          new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("price"), val: nativeToScVal(price, { type: "i128" }) }),
          new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("timestamp"), val: nativeToScVal(ts, { type: "u64" }) }),
        ]), ledger);
      }
      if (m === "latest_round") {
        return okSim(xdr.ScVal.scvMap([
          new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("answer"), val: nativeToScVal(price, { type: "i128" }) }),
          new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("round_id"), val: nativeToScVal(5247n, { type: "u32" }) }),
          new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("timestamp"), val: nativeToScVal(ts, { type: "u64" }) }),
        ]), ledger);
      }
      if (m === "read_price_and_timestamp") {
        return okSim(xdr.ScVal.scvVec([
          nativeToScVal(price, { type: "i128" }),
          nativeToScVal(ts * 1000n, { type: "u64" }),
        ]), ledger);
      }
      throw new Error(`unexpected method ${m}`);
    },
  };
}

describe("mainnet reader (4_COINS cases 21-24)", () => {
  it("refuses testnet passphrase outright", async () => {
    const out = await readReflectorMainnet(makeFakeRpc({ passphrase: Networks.TESTNET }), "XLM");
    expect(out).toMatchObject({ status: "INVALID", evidence: "MAINNET_READ", reason: "NETWORK_MISMATCH" });
  });

  it("case 21: stops the feed when decimals change from 14 to 8", async () => {
    const out = await readReflectorMainnet(makeFakeRpc({ decimals: 8 }), "XLM");
    expect(out).toMatchObject({ status: "INVALID", reason: "DECIMALS_MISMATCH" });
  });

  it("case 22: stops the feed when the contract WASM hash changes", async () => {
    const bad = "f".repeat(64);
    expect(await readReflectorMainnet(makeFakeRpc({ wasmHash: bad }), "XLM"))
      .toMatchObject({ status: "INVALID", reason: `WASM_HASH_MISMATCH:${REFLECTOR_MAINNET.contractId}` });
    expect(await readChainlinkMainnet(makeFakeRpc({ cacheHash: bad }), CHAINLINK_FEEDS_MAINNET.XLM))
      .toMatchObject({ status: "INVALID", reason: `WASM_HASH_MISMATCH:${CHAINLINK_FEEDS_MAINNET.XLM.cacheId}` });
    expect(await readRedStoneFeedMainnet(makeFakeRpc({ decimals: 8, adapterHash: bad }), REDSTONE_FEEDS_MAINNET.BTC))
      .toMatchObject({ status: "INVALID", reason: `WASM_HASH_MISMATCH:${REDSTONE_FEEDS_MAINNET.BTC.adapterId}` });
  });

  it("reads Reflector, RedStone BTC feed, and Chainlink with MAINNET_READ evidence", async () => {
    const ref = await readReflectorMainnet(makeFakeRpc(), "XLM");
    expect(ref.status).toBe("OK");
    if (ref.status === "OK") expect(ref.reading.atoms).toBe(11_776_828_352_742n);

    const rs = await readRedStoneFeedMainnet(makeFakeRpc({ decimals: 8, price: 4_935_154_971_600n }), REDSTONE_FEEDS_MAINNET.BTC);
    expect(rs.status).toBe("OK");
    if (rs.status === "OK") expect(rs.reading.feedTime).toBe(1_798_232_700n);

    const cl = await readChainlinkMainnet(makeFakeRpc({ decimals: 18, price: 117_763_701_888_317_600n }), CHAINLINK_FEEDS_MAINNET.XLM);
    expect(cl.status).toBe("OK");
    expect(MAINNET_ASSETS.USDC.issuer).toBe("GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN");
  });

  it("case 23 & 24: requires two RPCs to agree on value and ledger freshness", async () => {
    const goodA = { label: "a", server: makeFakeRpc() };
    const goodB = { label: "b", server: makeFakeRpc() };
    const ok = await readAgreedFromTwoRpcs(goodA, goodB, (s) => readReflectorMainnet(s, "XLM"));
    expect(ok.status).toBe("OK");
    expect(ok.evidence).toBe("MAINNET_READ");
    expect(ok.rpcLabel).toBe("a+b");

    // Case 23: lying RPC
    const liar = { label: "b", server: makeFakeRpc({ price: 99_999_999_999_99n }) };
    const disagree = await readAgreedFromTwoRpcs(goodA, liar, (s) => readReflectorMainnet(s, "XLM"));
    expect(disagree).toMatchObject({ status: "RPC_DISAGREE", reason: "VALUE_MISMATCH" });

    // Case 24: lagging RPC (>60 s behind)
    const lagging = { label: "b", server: makeFakeRpc({ closeTime: String(Number(CLOSE_TIME) - 120) }) };
    const lagged = await readAgreedFromTwoRpcs(goodA, lagging, (s) => readReflectorMainnet(s, "XLM"));
    expect(lagged).toMatchObject({ status: "RPC_LAGGING", reason: "LEDGER_SKEW_EXCEEDED" });
  });
});
