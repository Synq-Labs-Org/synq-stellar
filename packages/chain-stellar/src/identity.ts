import { Address, Asset, Contract, xdr } from "@stellar/stellar-sdk";
import { Refusal } from "@sync-stellar/domain";
import type { ChainClient } from "./client.ts";

export interface ContractIdentity {
  readonly address: string;
  readonly kind: "WASM" | "SAC";
  readonly wasmHash: string | null;
  /** "CODE:ISSUER" or "native", only for a SAC whose name derives back to this address. */
  readonly asset: string | null;
  readonly ledger: number;
}

export async function readContractIdentity(client: ChainClient, address: string): Promise<ContractIdentity> {
  const server = await client.rpc();
  const response = await server.getLedgerEntries(new Contract(address).getFootprint());
  const data = response.entries[0]?.val;
  if (!data || data.type !== "contractData") throw new Refusal("CONTRACT_NOT_FOUND", { address });
  const value = data.contractData.val;
  if (value.type !== "scvContractInstance") throw new Refusal("CONTRACT_NOT_FOUND", { address });
  const { executable, storage } = value.instance;
  const base = { address: Address.fromString(address).toString(), ledger: response.latestLedger };
  if (executable.type === "contractExecutableWasm") {
    return { ...base, kind: "WASM", wasmHash: Buffer.from(executable.wasmHash.toXdr()).toString("hex"), asset: null };
  }
  if (executable.type !== "contractExecutableStellarAsset") throw new Refusal("UNSUPPORTED_EXECUTABLE", { address });
  return { ...base, kind: "SAC", wasmHash: null, asset: sacAsset(storage, address, client.network.passphrase) };
}

function sacAsset(storage: xdr.ScMapEntry[] | null, address: string, passphrase: string): string | null {
  const metadata = storage?.find((e) => e.key.type === "scvSymbol" && e.key.sym.toString() === "METADATA")?.val;
  if (metadata?.type !== "scvMap") return null;
  const name = metadata.map?.find((e) => e.key.type === "scvSymbol" && e.key.sym.toString() === "name")?.val;
  if (name?.type !== "scvString") return null;
  const text = name.str.toString();
  const [code, issuer] = text.split(":");
  try {
    const asset = text === "native" ? Asset.native() : new Asset(code!, issuer!);
    return asset.contractId(passphrase) === address ? text : null;
  } catch {
    return null;
  }
}
