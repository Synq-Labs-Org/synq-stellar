import { afterEach, describe, expect, it, vi } from "vitest";
import { Address, xdr } from "../../../packages/payments/node_modules/@stellar/stellar-sdk/lib/esm/index.js";
import { contractFacts, currentLedger, NoAnswer, NODE_URL } from "../src/lib/chain-read.ts";
import { json } from "./helpers.ts";

function instanceXdr(contract: string, wasmHash: string, storage: [string, xdr.ScVal][]): string {
  return xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({
    ext: xdr.ExtensionPoint.v0(),
    contract: Address.fromString(contract).toScAddress(),
    key: xdr.ScVal.scvLedgerKeyContractInstance(),
    durability: xdr.ContractDataDurability.persistent,
    val: xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({
      executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.from(wasmHash, "hex")),
      storage: storage.map(([k, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(k)]), val })),
    })),
  })).toXdr("base64");
}

/** A group vault on testnet and its instance entry, as the node returned it. */
const VAULT = "CCFZQW4CPX3GWZXSJQBHM5F32LQ2CV375ZP53QBBMYKZLOH3IA4RX3TJ";
const ENTRY = "AAAABgAAAAAAAAABi5hbgn32a2byTAJ2dLvS4aFXf+5f3cAhZhWVuPtAORsAAAAUAAAAAQAAABMAAAAAKmFWbYO0X0SfoBrDSa4P2bvy1PoSgZQjvp2dxd4jSE0AAAABAAAAAQAAABAAAAABAAAAAQAAAA8AAAAGQ29uZmlnAAAAAAARAAAAAQAAAAUAAAAPAAAABWFzc2V0AAAAAAAAEgAAAAFQRc1ewHKado/VrQJQWFLfTwKNzoMOWsUiCbpISDsvAQAAAA8AAAAJYXV0aG9yaXR5AAAAAAAAEgAAAAEyHdTtVOJFgQHk4xkEiLyJv2Q8DohU9Aa7HNXkXFjzCAAAAA8AAAAHbWFuZGF0ZQAAAAASAAAAAYatO6tYK9PRDPS1Zb1lh6vdm11zU3tZN2GTmgekSwMVAAAADwAAABVtYXhfcXVvdGVfYWdlX2xlZGdlcnMAAAAAAAADAAAAZAAAAA8AAAARbWluX2ZpcnN0X2RlcG9zaXQAAAAAAAAKAAAAAAAAAAAAAAAAAJiWgA==";
const answer = (result: unknown) => vi.spyOn(globalThis, "fetch").mockImplementation(async () => json({ jsonrpc: "2.0", id: 1, result }));

describe("what the browser reads from the network itself", () => {
  afterEach(() => vi.restoreAllMocks());

  it("reads a contract's code and links, from the fixed node", async () => {
    const asked = answer({ entries: [{ xdr: ENTRY }] });
    const facts = (await contractFacts([VAULT, VAULT])).get(VAULT)!;
    expect(facts.code).toBe("2a61566d83b45f449fa01ac349ae0fd9bbf2d4fa12819423be9d9dc5de23484d");
    expect([...facts.links.keys()].sort()).toEqual(["asset", "authority", "mandate"]);
    expect(facts.links.get("asset")).toBe("CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA");
    expect(asked.mock.calls[0]![0]).toBe(NODE_URL);
    expect(JSON.parse(String(asked.mock.calls[0]![1]!.body)).params.keys).toHaveLength(1);
  });

  it("refuses when a contract is missing, is another one, or cannot be read", async () => {
    const other = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
    answer({ entries: [] });
    await expect(contractFacts([VAULT])).rejects.toThrow(NoAnswer);
    answer({ entries: [{ xdr: ENTRY }] });
    await expect(contractFacts([other])).rejects.toThrow(NoAnswer);
    await expect(contractFacts([VAULT, other])).rejects.toThrow(NoAnswer);
    for (const xdr of [ENTRY.slice(0, 80), `${ENTRY.replace(/=+$/, "")}AAAA`, "", 5]) {
      answer({ entries: [{ xdr }] });
      await expect(contractFacts([VAULT])).rejects.toThrow(NoAnswer);
    }
  });

  it("reads tuple Config from asset-authority and separate Mandate/Vault keys from older authority", async () => {
    const authority = Address.contract(Buffer.alloc(32, 8)).toString();
    const mandate = Address.contract(Buffer.alloc(32, 9)).toString();
    const hash = "aa".repeat(32);
    answer({
      entries: [{
        xdr: instanceXdr(authority, hash, [["Config", xdr.ScVal.scvVec([Address.fromString(mandate).toScVal(), Address.fromString(VAULT).toScVal()])]]),
      }],
    });
    const assetAuth = (await contractFacts([authority])).get(authority)!;
    expect(assetAuth.code).toBe(hash);
    expect(assetAuth.links.get("mandate")).toBe(mandate);
    expect(assetAuth.links.get("vault")).toBe(VAULT);

    answer({
      entries: [{
        xdr: instanceXdr(authority, hash, [["Mandate", Address.fromString(mandate).toScVal()], ["Vault", Address.fromString(VAULT).toScVal()]]),
      }],
    });
    const legacyAuth = (await contractFacts([authority])).get(authority)!;
    expect(legacyAuth.code).toBe(hash);
    expect(legacyAuth.links.get("Mandate")).toBe(mandate);
    expect(legacyAuth.links.get("Vault")).toBe(VAULT);
  });

  it("reads the current ledger, and refuses any other answer", async () => {
    answer({ status: "healthy", latestLedger: 6415827 });
    expect(await currentLedger()).toBe(6415827);
    for (const result of [{ status: "unhealthy", latestLedger: 5 }, { status: "healthy", latestLedger: "5" }, { status: "healthy", latestLedger: 0 }, null]) {
      answer(result);
      await expect(currentLedger()).rejects.toThrow(NoAnswer);
    }
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("down"));
    await expect(currentLedger()).rejects.toThrow(NoAnswer);
  });
});
