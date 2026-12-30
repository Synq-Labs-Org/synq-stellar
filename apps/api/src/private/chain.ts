/** Reading the pool through its view calls, and the check that it is the pool this server was told of. */
import { createHash } from "node:crypto";
import { Asset, Contract, rpc, xdr } from "@stellar/stellar-sdk";
import { readContract, type ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { XLM } from "@sync-stellar/registry";
import { address, u32, verifyingKeyVal, word } from "./xdr.ts";

/** Blend's test dollar. */
export const TEST_DOLLAR = "CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU";
export const POOL_TOKENS = [XLM.contract, TEST_DOLLAR] as const;

export interface PoolNote { readonly position: number; readonly leaf: string; readonly sealed: string }
export interface PoolHead { readonly count: number; readonly root: string; /** Unix seconds of a ledger closed no later than these were read. */ readonly time: number }

export interface PoolReader {
  head(): Promise<PoolHead>;
  note(position: number): Promise<PoolNote>;
  isSpent(nullifier: string): Promise<boolean>;
  /** The hash of the code the pool runs, and what it was made with, from the contract's own storage. */
  identity(): Promise<{ wasmHash: string | null; verifier: xdr.ScVal | null; config: xdr.ScVal | null }>;
}

export interface PoolFacts {
  readonly pool: string;
  readonly wasmHash: string;
  readonly verifyingKeyHash: string;
  readonly maxPayIn: readonly [bigint, bigint];
  readonly maxTotal: readonly [bigint, bigint];
  readonly tokens: readonly [string, string];
}

export function poolReader(client: ChainClient, pool: string): PoolReader {
  // An archived entry is restored by the node in the simulation, so a spent note still reads as spent.
  const read = async (fn: string, args: xdr.ScVal[] = []) => readContract(client, pool, fn, args, { archived: true });
  const hex = (value: unknown, length: number): string => {
    if (!(value instanceof Uint8Array) || value.length !== length) throw new Refusal("READ_UNAVAILABLE");
    return Buffer.from(value).toString("hex");
  };
  const count = async () => Number((await read("count")).value);
  return {
    async head() {
      const server = await client.rpc() as rpc.Server;
      const time = Number((await server.getLatestLedger()).closeTime);
      if (!Number.isSafeInteger(time) || time <= 0) throw new Refusal("READ_UNAVAILABLE");
      for (let attempt = 0; attempt < 4; attempt++) {
        const before = await count();
        const root = hex((await read("root")).value, 32);
        if (await count() === before) return { count: before, root, time };
      }
      throw new Refusal("READ_UNAVAILABLE");
    },
    async note(position) {
      const found = (await read("note", [u32(position)])).value as { leaf?: unknown; sealed?: unknown } | null | undefined;
      return { position, leaf: hex(found?.leaf, 32), sealed: hex(found?.sealed, 176) };
    },
    async isSpent(nullifier) {
      const { value } = await read("is_spent", [word(nullifier)]);
      if (typeof value !== "boolean") throw new Refusal("READ_UNAVAILABLE");
      return value;
    },
    async identity() {
      const server = await client.rpc() as rpc.Server;
      const data = (await server.getLedgerEntries(new Contract(pool).getFootprint())).entries[0]?.val;
      if (!data || data.type !== "contractData" || data.contractData.val.type !== "scvContractInstance") throw new Refusal("CONTRACT_NOT_FOUND", { address: pool });
      const { executable, storage } = data.contractData.val.instance;
      // A contract enum's plain case is stored as a list of its name.
      const stored = (name: string) => storage?.find((e) => e.key.type === "scvVec" && e.key.vec?.[0]?.type === "scvSymbol" && e.key.vec[0].sym.toString() === name)?.val ?? null;
      return {
        wasmHash: executable.type === "contractExecutableWasm" ? Buffer.from(executable.wasmHash.toXdr()).toString("hex") : null,
        verifier: stored("Verifier"), config: stored("Config"),
      };
    },
  };
}

const field = (map: xdr.ScVal, name: string): xdr.ScVal | undefined =>
  map.type === "scvMap" ? map.map?.find((e) => e.key.type === "scvSymbol" && e.key.sym.toString() === name)?.val : undefined;

/**
 * Refuses a pool that is not exactly the expected code, holding the verifying key of the given file, with the two test
 * coins. `verifyingKey` is the bytes of transact.vk.json and `verifyingKeyHash` their sha256, which wallets compare.
 */
export async function checkPool(
  reader: PoolReader, passphrase: string, expected: { pool: string; wasmHash: string; verifyingKeyHash: string; verifyingKey: Uint8Array },
): Promise<PoolFacts> {
  const bad = (invalid: string) => new Refusal("ENV_INVALID", { invalid });
  const { pool, wasmHash, verifyingKeyHash } = expected;
  const found = await reader.identity();
  if (found.wasmHash !== wasmHash) throw bad("PRIVATE_POOL_WASM_HASH");
  if (createHash("sha256").update(expected.verifyingKey).digest("hex") !== verifyingKeyHash) throw bad("PRIVATE_POOL_VK_HASH");
  if (found.verifier?.toXdr("base64") !== verifyingKeyVal(expected.verifyingKey).toXdr("base64")) throw bad("PRIVATE_POOL_VK_HASH");
  const list = (name: string) => {
    const value = found.config ? field(found.config, name) : undefined;
    if (value?.type !== "scvVec" || value.vec?.length !== 2) throw bad(`PRIVATE_POOL_ID.${name}`);
    return value.vec;
  };
  // The native token's address shows that this node and these pins are the test network's.
  if (Asset.native().contractId(passphrase) !== XLM.contract) throw bad("STELLAR_NETWORK_PASSPHRASE");
  if (list("tokens").some((token, i) => token.toXdr("base64") !== address(POOL_TOKENS[i]!).toXdr("base64"))) throw bad("PRIVATE_POOL_ID.tokens");
  const amounts = (name: string) => list(name).map((v) => {
    if (v.type !== "scvI128") throw bad(`PRIVATE_POOL_ID.${name}`);
    const value = (BigInt(v.i128.hi.toString()) << 64n) + BigInt(v.i128.lo.toString());
    if (value <= 0n) throw bad(`PRIVATE_POOL_ID.${name}`);
    return value;
  }) as [bigint, bigint];
  return { pool, wasmHash, verifyingKeyHash, maxPayIn: amounts("max_pay_in"), maxTotal: amounts("max_total"), tokens: [...POOL_TOKENS] };
}
