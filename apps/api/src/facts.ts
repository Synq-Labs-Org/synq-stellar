/** The agent runtime's view of one group: chain state, market observations and the group's own chat. All reads. */
import type { FactsInput } from "@sync-stellar/agent-runtime";
import { readContract, type ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { buildSnapshot, decisionSnapshot, type MarketSnapshot } from "@sync-stellar/intelligence";
import type { ActiveMandate, DecisionSnapshot, Lease, VaultState } from "@sync-stellar/kernel";
import { readActive, verifiedContracts, type ChainActive, type Pool, type WasmPins } from "@sync-stellar/ledger";
import { nativeToScVal } from "@stellar/stellar-sdk";
import { readPeriodSpent, readPositionValue, readValuation } from "./chain-reads.ts";
import type { MarketReader } from "./market.ts";

const hex = (v: unknown): string => Buffer.from(v as Uint8Array).toString("hex");
/** Seconds a decision snapshot stays usable after its oldest observation. */
const SNAPSHOT_TTL = 300n;
const MAX_LEDGER_SPREAD = 20;

export function mandateOf(a: ChainActive): ActiveMandate {
  const p = a.params;
  return {
    hash: hex(a.hash), epoch: a.epoch, paused: a.paused, agentRevoked: a.agent_revoked,
    params: {
      version: p.version, groupId: hex(p.group_id), networkId: hex(p.network_id), vault: p.vault, authority: p.authority, asset: p.asset,
      members: p.members, pools: p.pools.map((r) => ({ pool: r.pool, wasmHash: hex(r.wasm_hash), maxExposureBps: r.max_exposure_bps })),
      debt: p.debt ? { asset: p.debt.asset, maxDebt: p.debt.max_debt, minHealthBps: p.debt.min_health_bps } : null,
      minLiquidBps: p.min_liquid_bps, maxAction: p.max_action, maxPeriodSpend: p.max_period_spend, periodSecs: p.period_secs,
      agentBudget: p.agent_budget, agent: p.agent, agentExpiresAt: p.agent_expires_at, oracleMaxAge: p.oracle_max_age,
      oracleMaxDevBps: p.oracle_max_dev_bps, approvalDeadline: p.approval_deadline, expiresAt: p.expires_at, termsHash: hex(p.terms_hash),
    },
  };
}

interface ChainLease {
  id: bigint; parent: bigint | null | undefined; depth: number; holder: string; mandate_hash: Uint8Array; epoch: number; actions: number; pools: string[];
  max_action: bigint; budget: bigint; reserved: bigint; spent: bigint; expires_at: bigint; revoked: boolean;
}

export interface GroupFacts {
  readonly facts: FactsInput & { mandate: ActiveMandate; vault: VaultState; lease: Lease[] };
  readonly market: MarketSnapshot;
  readonly decision: DecisionSnapshot;
  readonly now: { readonly time: bigint; readonly ledger: number };
}

export async function readGroupFacts(
  deps: { pool: Pool; client: ChainClient; pins: WasmPins; market: MarketReader }, groupId: string,
): Promise<GroupFacts> {
  const { pool, client } = deps;
  const contracts = await verifiedContracts(pool, client, deps.pins, groupId);
  const active = await readActive(client, contracts.mandate);
  if (!active) throw new Refusal("MANDATE_NOT_OPEN");
  const mandate = mandateOf(active);
  const clock = async () => {
    const latest = await (await client.rpc()).getLatestLedger();
    return { time: BigInt(latest.closeTime), ledger: latest.sequence };
  };
  const started = await clock();

  const [value, positions, periodSpent, read] = await Promise.all([
    readValuation(client, contracts.vault),
    Promise.all(mandate.params.pools.map(async (r) => ({ pool: r.pool, value: await readPositionValue(client, contracts.vault, r.pool) }))),
    readPeriodSpent(client, contracts.authority, mandate.params.periodSecs, started.time),
    deps.market.read(contracts.vault),
  ]);
  // Read after the observations: the kernel refuses a snapshot from a ledger later than the decision's.
  const now = await clock();
  const market = buildSnapshot({ networkId: client.network.networkId, required: [...read.required], observations: [...read.observations] }, { maxLedgerSpread: MAX_LEDGER_SPREAD });
  // No venue contract is pinned yet, so the kernel refuses every ENTER and EXIT.
  const decision = decisionSnapshot(market, read.guards({ maxAge: mandate.params.oracleMaxAge, maxDevBps: mandate.params.oracleMaxDevBps }), SNAPSHOT_TTL, now.time, []);

  const root = await pool.query<{ lease_id: string }>("SELECT lease_id FROM group_leases WHERE group_id = $1 AND epoch = $2 AND mandate_hash = $3", [groupId, mandate.epoch, mandate.hash]);
  const lease: Lease[] = [];
  if (root.rows[0]) {
    const found = (await readContract(client, contracts.authority, "lease", [nativeToScVal(BigInt(root.rows[0].lease_id), { type: "u64" })])).value as ChainLease | null | undefined;
    if (found) {
      lease.push({
        id: found.id, parent: found.parent ?? null, depth: found.depth, holder: found.holder, mandateHash: hex(found.mandate_hash), epoch: found.epoch,
        actions: found.actions, pools: found.pools, maxAction: found.max_action, budget: found.budget, reserved: found.reserved, spent: found.spent,
        expiresAt: found.expires_at, revoked: found.revoked,
      });
    }
  }

  // Queued or unresolved agent actions count against every limit until the chain answers.
  const open = await pool.query<{ body: { nonce: string; leaseId: string; pool: string; amount: string } }>(
    `SELECT p.body FROM executions e JOIN plans p ON p.id = e.plan_id WHERE e.group_id = $1 AND e.kind = 'AGENT_EXECUTE'
       AND e.state NOT IN ('RECONCILED','REJECTED','FAILED','CONFIRMED') LIMIT 64`, [groupId]);
  const messages = await pool.query<{ seq: string; actor: string; text: string }>(
    "SELECT seq, actor, payload->>'text' AS text FROM chat_events WHERE group_id = $1 AND kind = 'MESSAGE' AND actor <> 'system' AND NOT (payload ? 'erased') ORDER BY seq DESC LIMIT 100", [groupId]);

  const vault: VaultState = {
    networkId: client.network.networkId, vault: contracts.vault, idle: value.idle, positions, debt: value.debt,
    // Without debt nothing can be unhealthy. With debt the health is not read here, and the kernel refuses what depends on it.
    healthBps: value.debt === 0n ? 0xffffffff : null,
    pendingExitClaims: value.reserved_exits, periodSpent, usedNonces: [],
    outstanding: open.rows.map(({ body }) => ({ nonce: body.nonce, leaseId: BigInt(body.leaseId), pool: body.pool, amount: BigInt(body.amount) })),
  };
  const facts = {
    mandate, vault, lease,
    market: { snapshot: decision, rates: [...read.rates] },
    messages: messages.rows.reverse().map((m) => ({ seq: String(m.seq), actor: m.actor, text: m.text.slice(0, 4000) })),
  } as unknown as GroupFacts["facts"];
  return { facts, market, decision, now };
}
