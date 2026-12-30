/** Real Postgres in a throwaway database, fixture RPC (LOCAL_UNIT chain data). */
import { randomBytes } from "node:crypto";
import { createChainClient, type Checkpoint } from "../../../packages/chain-stellar/src/index.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { enqueue } from "../../../workers/execution/src/outbox.ts";
import { createProcessor, type ProcessorConfig } from "../../../workers/execution/src/processor.ts";
import { allowed, CONTRACTS, Keypair, NETWORK_ID, SNAPSHOT_ID, VaultRpc } from "../../../workers/execution/test/fixtures.ts";

export type Db = Awaited<ReturnType<typeof temporaryDatabase>>;
export const GROUP = "00000000-0000-4000-8000-000000000002";

export async function seededDatabase(): Promise<Db> {
  const db = await temporaryDatabase();
  const user = "00000000-0000-4000-8000-000000000001";
  await db.pool.query("INSERT INTO users (id, display_name, network_id) VALUES ($1, 'fixture', $2)", [user, NETWORK_ID]);
  await db.pool.query("INSERT INTO groups (id, chain_group_id, name, created_by) VALUES ($1, $2, 'fixture', $3)", [GROUP, "4".repeat(64), user]);
  await db.pool.query("INSERT INTO snapshots (id, schema_version, ledger_from, ledger_to, quality, body) VALUES ($1, 1, 1, 1, 'FIXTURE', '{}')", [SNAPSHOT_ID]);
  return db;
}

/** Random, because Temporal outlives a test run: a repeated nonce would join the finished workflow of an earlier run. */
export const nextNonce = () => randomBytes(32).toString("hex");

export function harness(db: Db, options: { agentPaysFee?: boolean } = {}) {
  const agent = Keypair.random();
  const source = options.agentPaysFee ? agent : Keypair.random();
  const rpc = new VaultRpc(agent.publicKey(), NETWORK_ID);
  const logs: string[] = [];
  const make = (over: Partial<ProcessorConfig> = {}) => createProcessor({
    pool: db.pool, client: createChainClient({ rpcUrl: "https://fixture.invalid", server: rpc.asPort() }), deployment: CONTRACTS, agent, source,
    maxFeeStroops: 100_000n, poll: { attempts: 2, intervalMs: 1 }, log: (line) => logs.push(line), ...over,
  });
  const dieAt = (point: Checkpoint) => make({ checkpoint: (p) => { if (p === point) throw new Error(`crash ${point}`); } });
  const queue = async (over: Parameters<typeof allowed>[2] = {}) => {
    const decided = allowed(agent.publicKey(), rpc.now, { nonce: nextNonce(), ...over });
    return { ...decided, ...(await enqueue(db.pool, { groupId: GROUP, ...decided })) };
  };
  const row = async (id: string) => (await db.pool.query("SELECT * FROM executions WHERE id = $1", [id])).rows[0];
  return { agent, source, rpc, logs, make, dieAt, queue, row };
}
