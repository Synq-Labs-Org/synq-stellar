/**
 * DCA port `find`/`submit` over the chapter 28 execution pipeline and the `executions` table. The row's action key is
 * the slot key: bytes are persisted before they are sent and an uncertain send is only looked up by hash, so a key
 * never produces a second transaction. The caller supplies the call, its exact authorization and the signers.
 */
import { createPipeline, type ActionRequest, type AuthSigner, type ChainClient, type EnvelopeSigner, type ExecutionRecord, type PipelineDeps } from "@sync-stellar/chain-stellar";
import { createExecutionStore, type Pool } from "@sync-stellar/ledger";
import type { ExecutionView, SlotAction } from "./runner.ts";

export const DCA_KIND = "DCA_SLOT";

export interface PipelineExecutorDeps {
  readonly pool: Pool;
  readonly client: ChainClient;
  readonly envelopeSigner: EnvelopeSigner;
  readonly authSigners?: readonly AuthSigner[];
  /** The one call this slot makes and the whole authorization tree it may carry. Must be a pure function of the action. */
  request(action: SlotAction): Pick<ActionRequest, "call" | "auth">;
  /** Reads the received amount from the confirmed record; null when the effect cannot be shown. */
  measure(record: ExecutionRecord): Promise<bigint | null>;
  readonly maxFeeStroops: bigint;
  /** Unix seconds. */
  readonly now: () => number;
  readonly poll?: PipelineDeps["poll"];
  readonly checkpoint?: PipelineDeps["checkpoint"];
}

/** States from which nothing has ever been sent. */
const UNSENT: readonly string[] = ["PROPOSED", "VALIDATED", "RESERVED", "SIMULATED", "SIGNED_PERSISTED"];

export function createPipelineExecutor(deps: PipelineExecutorDeps) {
  const store = createExecutionStore(deps.pool);

  const pipeline = (minOut: bigint) => createPipeline({
    client: deps.client, store, envelopeSigner: deps.envelopeSigner,
    ...(deps.authSigners ? { authSigners: deps.authSigners } : {}),
    ...(deps.poll ? { poll: deps.poll } : {}),
    ...(deps.checkpoint ? { checkpoint: deps.checkpoint } : {}),
    verifyEffect: async (record) => {
      const received = await deps.measure(record);
      return { ok: received !== null && received >= minOut, effect: { received: received?.toString() ?? null } };
    },
  });

  function view(record: ExecutionRecord): ExecutionView {
    const observed = record.effect?.observed as { received?: string | null } | undefined;
    if (record.state === "RECONCILED" && record.txHash && observed?.received) {
      return { state: "FILLED", txHash: record.txHash, received: BigInt(observed.received) };
    }
    if (record.state === "REJECTED" || record.state === "FAILED") {
      return { state: "FAILED", txHash: record.txHash, reason: record.denialCode ?? record.state };
    }
    // Everything else, including UNKNOWN and a postcondition mismatch, may still have happened.
    return { state: "PENDING", txHash: record.txHash, unsent: UNSENT.includes(record.state) };
  }

  const idFor = async (actionKey: string): Promise<string | null> => {
    const { rows } = await deps.pool.query<{ id: string }>("SELECT id FROM executions WHERE action_key = $1 AND kind = $2", [actionKey, DCA_KIND]);
    return rows[0]?.id ?? null;
  };

  return {
    async find(actionKey: string): Promise<ExecutionView | null> {
      const id = await idFor(actionKey);
      return id ? view(await store.get(id)) : null;
    },
    async drop(actionKey: string, reason: string): Promise<ExecutionView> {
      const id = await idFor(actionKey);
      if (!id) return { state: "FAILED", txHash: null, reason };
      return store.withLane(deps.envelopeSigner.publicKey, async () => {
        const record = await store.get(id);
        if (!UNSENT.includes(record.state)) return view(record);
        const to = record.state === "SIGNED_PERSISTED" ? "FAILED" : "REJECTED";
        return view(await store.transition(record.id, record.version, to, { denialCode: reason }));
      });
    },
    async submit(action: SlotAction): Promise<ExecutionView> {
      const id = await idFor(action.actionKey);
      if (id) {
        const record = await store.get(id);
        // Sent or settled: look it up, never rebuild it.
        if (record.state === "SUBMITTED" || record.state === "UNKNOWN" || record.state === "CONFIRMED") {
          return view(await pipeline(action.minOut).reconcileById(id));
        }
        if (record.state === "RECONCILED" || record.state === "REJECTED" || record.state === "FAILED") return view(record);
      }
      const ttl = action.deadline - deps.now();
      // Unsigned or unsent work past its deadline is not started; an existing row resolves itself by hash above.
      if (ttl <= 0 && !id) return { state: "FAILED", txHash: null, reason: "DEADLINE_PASSED" };
      const record = await pipeline(action.minOut).run({
        ...deps.request(action), actionKey: action.actionKey, kind: DCA_KIND, groupId: action.groupId,
        source: deps.envelopeSigner.publicKey, maxFeeStroops: deps.maxFeeStroops, ttlSeconds: Math.max(1, Math.min(120, ttl)),
      });
      return view(record);
    },
  };
}
