/**
 * Opens the agent's root lease once per mandate epoch. The only thing its signers will sign is
 * `authority.open_root(agent)`; the lease the contract builds is bounded by the active mandate, not by this code.
 */
import { Address, Keypair, scValToNative, Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import {
  createPipeline, keypairAuthSigner, keypairEnvelopeSigner, type ChainClient, type ExecutionRecord, type PipelineDeps,
} from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { agentReservation, type AgentLimits } from "./limits.ts";
import { createExecutionStore, readActive, verifiedContracts, type Pool, type WasmPins } from "@sync-stellar/ledger";

export interface LeaseConfig {
  readonly pool: Pool;
  readonly client: ChainClient;
  readonly pins: WasmPins;
  readonly agent: Keypair;
  readonly source: Keypair;
  readonly maxFeeStroops: bigint;
  readonly limits?: AgentLimits;
  readonly poll?: PipelineDeps["poll"];
  readonly log?: (line: string) => void;
}

function signers(config: LeaseConfig, authority: string) {
  const passphrase = config.client.network.passphrase;
  const agent = keypairAuthSigner(config.agent);
  const envelope = keypairEnvelopeSigner(config.source);
  const check = (contract: xdr.ScAddress, fn: string, args: readonly xdr.ScVal[]) => {
    if (Address.fromScAddress(contract).toString() !== authority || fn !== "open_root" || args.length !== 1
      || scValToNative(args[0]!) !== config.agent.publicKey()) throw new Refusal("SIGN_REFUSED", { field: "call" });
  };
  const checkTree = (node: xdr.SorobanAuthorizedInvocation) => {
    const fn = node.function;
    if (fn.type !== "sorobanAuthorizedFunctionTypeContractFn" || node.subInvocations.length) throw new Refusal("SIGN_REFUSED", { field: "auth" });
    check(fn.contractFn.contractAddress, fn.contractFn.functionName.toString(), fn.contractFn.args);
  };
  return {
    envelope: {
      publicKey: envelope.publicKey,
      async signEnvelope(txXdr: string, network: string) {
        const tx = TransactionBuilder.fromXdr(txXdr, passphrase);
        const op = tx instanceof Transaction && tx.operations.length === 1 ? tx.operations[0] : undefined;
        if (network !== passphrase || op?.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract") {
          throw new Refusal("SIGN_REFUSED", { field: "operation" });
        }
        check(op.func.invokeContract.contractAddress, op.func.invokeContract.functionName.toString(), op.func.invokeContract.args);
        for (const entry of op.auth ?? []) checkTree(entry.rootInvocation);
        return envelope.signEnvelope(txXdr, network);
      },
    },
    auth: {
      address: agent.address,
      async signAuthEntry(entryXdr: string, validUntilLedger: number, network: string) {
        if (network !== passphrase) throw new Refusal("NETWORK_MISMATCH");
        checkTree(xdr.SorobanAuthorizationEntry.fromXdr(entryXdr, "base64").rootInvocation);
        return agent.signAuthEntry(entryXdr, validUntilLedger, network);
      },
    },
  };
}

export async function openLeases(config: LeaseConfig): Promise<void> {
  const { pool, client } = config;
  const store = createExecutionStore(pool);
  const agent = config.agent.publicKey();
  const { rows } = await pool.query<{ group_id: string }>(
    `SELECT m.group_id FROM mandates m WHERE m.state = 'ACTIVE' AND m.params->>'agent' = $1
       AND NOT EXISTS (SELECT 1 FROM group_leases l WHERE l.group_id = m.group_id AND l.mandate_hash = m.hash)`, [agent]);
  for (const { group_id: groupId } of rows) {
    try {
      const { authority, mandate } = await verifiedContracts(pool, client, config.pins, groupId);
      const active = await readActive(client, mandate);
      if (!active || active.paused || active.agent_revoked || active.params.agent !== agent) continue;
      const guard = signers(config, authority);
      const pipeline = createPipeline({
        client, store, envelopeSigner: guard.envelope, authSigners: [guard.auth], reservation: agentReservation(groupId, config.limits), ...(config.poll ? { poll: config.poll } : {}),
      });
      const prefix = `lease:${authority}:${active.epoch}:`;
      const failed = await pool.query<{ n: number; recent: boolean }>(
        "SELECT count(*)::int AS n, COALESCE(max(updated_at) > now() - interval '1 minute', false) AS recent FROM executions WHERE action_key LIKE $1 AND state IN ('REJECTED','FAILED')",
        [`${prefix}%`]);
      // The loop runs every second; a lease that cannot be opened must not add a row and group events each time.
      if (failed.rows[0]!.recent) continue;
      const actionKey = `${prefix}${failed.rows[0]!.n + 1}`;
      const call = { contract: authority, fn: "open_root", args: [Address.fromString(agent).toScVal()] };
      // The same key resumes a row a crash left behind, whatever its state: prepared again only if nothing was sent,
      // looked up by hash if something was. Its return value is the lease id.
      const record: ExecutionRecord = await pipeline.run({
        actionKey, kind: "LEASE_OPEN", groupId, source: config.source.publicKey(), call,
        auth: [{ address: agent, invocation: call }], maxFeeStroops: config.maxFeeStroops,
      });
      const value = record.effect?.returnValue;
      if ((record.state !== "CONFIRMED" && record.state !== "RECONCILED") || typeof value !== "string") continue;
      const lease = scValToNative(xdr.ScVal.fromXdr(value, "base64")) as bigint;
      await pool.query("INSERT INTO group_leases (group_id, epoch, mandate_hash, lease_id) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING",
        [groupId, active.epoch, Buffer.from(active.hash).toString("hex"), lease.toString()]);
    } catch (error) {
      config.log?.(`group ${groupId} lease not opened ${error instanceof Refusal ? error.code : "PROVIDER_ERROR"}`);
    }
  }
}
