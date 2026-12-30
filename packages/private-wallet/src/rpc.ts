/** Reading the pool through its view calls, on a node that has been checked to be testnet's. */
import { rpc } from "@stellar/stellar-sdk";
import { readContract, type ChainClient } from "@sync-stellar/chain-stellar";
import { poolReaderOver, type PoolReader } from "./pool-reader.ts";

export type { PoolConfig, PoolReader } from "./pool-reader.ts";

export function poolReader(client: ChainClient, pool: string): PoolReader {
  return poolReaderOver({
    // An archived entry is still an answer: the node restores it in the simulation, and a spent note stays spent.
    read: async (fn, args = []) => (await readContract(client, pool, fn, args, { archived: true })).value,
    time: async () => Number((await (await client.rpc() as rpc.Server).getLatestLedger()).closeTime),
  });
}
