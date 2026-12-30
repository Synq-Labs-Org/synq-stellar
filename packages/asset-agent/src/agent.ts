/**
 * The agent's path for asset groups: read the group, let the planner propose, check with the kernel, queue one ticket,
 * and send it through the shared pipeline. Records live in `plans` and `executions`, as for the present groups.
 * One action of a group is open at a time, and one that was sent is settled by its hash or its nonce before any other.
 */
import { randomUUID } from "node:crypto";
import { Address, Keypair, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { assetCalls, chainReads, findGroup, listReadyGroups, type AssetGroup, PINNED_ORACLE, reviewPool, type PoolReview, verifyPools, verifySources, type OracleConfig } from "@sync-stellar/asset-groups";
import { createPipeline, toWire, type ChainClient, type Checkpoint, type ExecutionRecord, type PipelineDeps, type Reservation } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { contentHash, evaluateAssetAction, parseAssetAction, RATE_SCALE, type AssetActionPlan, type AssetDecision } from "@sync-stellar/kernel";
import { createExecutionStore, putSnapshot, withAdvisoryLock, withTransaction, type Pool } from "@sync-stellar/ledger";
import { guardedSigners } from "./guard.ts";
import { IntentSchema, PLANNER_ASSETS, type AssetPlanner, type Intent, type PlannerInput } from "./planner.ts";
import { nonceUsed, readGroupView, type GroupView } from "./snapshot.ts";

export const ASSET_AGENT_KIND = "ASSET_AGENT";
export const ASSET_LEASE_KIND = "LEASE_OPEN";

export interface AgentLimits {
  readonly perGroup: { maxStroops: bigint; maxOperations: number };
  readonly global: { maxStroops: bigint; maxOperations: number };
}
/** Fees the agent's own account may spend in a UTC day. */
export const DEFAULT_LIMITS: AgentLimits = {
  perGroup: { maxStroops: 200_000_000n, maxOperations: 100 },
  global: { maxStroops: 2_000_000_000n, maxOperations: 1000 },
};

export interface AssetAgentConfig {
  /** The price sources a two-asset vault must name; the pinned testnet ones unless a test gives its own. */
  readonly oracle?: OracleConfig;
  readonly pool: Pool;
  readonly client: ChainClient;
  /** Its own flag, off unless set. Off: nothing is planned or signed; what was sent is still looked up. */
  readonly enabled: boolean;
  /** The account the signed terms name. */
  readonly agent: Keypair;
  /** Fee and sequence account: the service's own, never a member's. */
  readonly source: Keypair;
  readonly maxFeeStroops: bigint;
  readonly planner: AssetPlanner;
  readonly limits?: AgentLimits;
  /** A ticket's life, in seconds. */
  readonly ticketSeconds?: number;
  /** How a pool is judged; the build's own review unless a test, which lends to pools that do not exist, gives its own. */
  readonly review?: typeof reviewPool;
  readonly reviewTimeoutMs?: number;
  readonly maxMovesPerDay?: number;
  /** Rest between a move and the next one that only evens out two pools. Leaving a pool and refilling cash never wait. */
  readonly restSeconds?: number;
  /** Wait after a refused or failed action before the next. */
  readonly retryAfterSeconds?: number;
  readonly poll?: PipelineDeps["poll"];
  readonly checkpoint?: (point: Checkpoint) => void;
  /** Codes and ids only. */
  readonly log?: (line: string) => void;
}

export type AgentResult =
  | { readonly outcome: "OFF" | "NOT_THIS_AGENT" | "STOPPED" | "HOLD" | "BACKING_OFF" }
  | { readonly outcome: "DENIED"; readonly planId: string; readonly reasons: readonly string[] }
  | { readonly outcome: "BUSY" | "QUEUED"; readonly executionId: string };

const OPEN_UNSENT = ["PROPOSED", "VALIDATED", "RESERVED", "SIMULATED", "SIGNED_PERSISTED"];
const IN_FLIGHT = ["SUBMITTED", "UNKNOWN"];
/** A pool the agent saw fail badly enough to leave takes nothing for this long after it was last seen so. */
export const POOL_LEFT_HOLD_SECONDS = 86_400;
/** Moves of one group in a day past which nothing more is lent or evened out. Bringing money back has no limit. */
export const MAX_MOVES_PER_DAY = 12;
/** A review of a pool that takes longer than this counts as one that could not be made. */
export const REVIEW_TIMEOUT_MS = 10_000;
/** Refusals about the reader or the moment, not about the ticket: the row waits and its deadline bounds the wait. */
const TRANSIENT = ["READ_FAILED", "READ_UNAVAILABLE", "READ_BEHIND", "CONTRACT_NOT_FOUND", "RESTORE_REQUIRED", "RPC_LAGGING", "SEQUENCE_LANE_BUSY", "STALE_EXECUTION", "ILLEGAL_TRANSITION"];
/** Gained by a supply less this, for the pool's rounding. */
const ROUNDING = 2n;

const lockOf = (vault: string) => `sync-stellar:asset-agent:${vault}`;
export const actionKeyOf = (p: AssetActionPlan) => `asset-agent:${p.vault}:${p.epoch}:${p.nonce}`;

/** Paused, revoked or out of time: nothing is planned or signed. */
const stopped = (view: GroupView) =>
  view.mandate.paused || view.mandate.agentRevoked || view.now >= view.mandate.params.expiresAt || view.now >= view.mandate.params.agentExpiresAt;

const slotOf = (asset: (typeof PLANNER_ASSETS)[number]): 0 | 1 => (asset === "XLM" ? 1 : 0);

export function plannerInput(
  view: GroupView, verdicts?: ReadonlyMap<string, PoolReview["verdict"]>, settled = true, maySupply = true,
): PlannerInput {
  const { mandate: { params }, snapshot, held, now } = view;
  const left = (a: bigint, b: bigint) => (a > b ? a - b : 0n);
  return {
    totalShares: snapshot.totalShares, lockedShares: snapshot.lockedShares,
    assets: PLANNER_ASSETS.flatMap((asset) => {
      // A euro group's first slot holds EURC and nothing is called USDC in it.
      if (params.mode === "MIXED" ? asset === "EURC" : params.mode !== `${asset}_ONLY`) return [];
      const index = slotOf(asset);
      const terms = params.assets[index];
      const window = snapshot.agentWindow[index];
      return [{
        asset, settled, maySupply, free: snapshot.free[index], earmarked: snapshot.earmarked[index], held: held[index], minLiquidBps: terms.minLiquidBps,
        maxAction: terms.maxAction, budgetLeft: left(terms.agentBudget, snapshot.agentSpent[index]),
        periodLeft: left(terms.maxPeriodSpend, now - window.start >= params.periodSecs ? 0n : window.used),
        pools: params.pools.filter((p) => p.asset === index).map((rule) => {
          const at = snapshot.positions.find((p) => p.pool === rule.pool && p.asset === index)!;
          const verdict = verdicts?.get(`${rule.pool}/${index}`);
          return {
            pool: rule.pool, value: (at.bTokens * at.rate) / RATE_SCALE, liquidity: at.liquidity, maxExposureBps: rule.maxExposureBps,
            ...(verdict ? { verdict } : {}),
          };
        }),
      }];
    }),
  };
}

/** The plan as the kernel reads it. Only the action, asset, pool and amount come from the planner. */
function planOf(group: AssetGroup, view: GroupView, intent: Exclude<Intent, { action: "HOLD" }>, attempt: number, ticketSeconds: number, networkId: string) {
  const { params, hash, epoch } = view.mandate;
  const index = slotOf(intent.asset);
  const amount = BigInt(intent.amount);
  let minEffect = amount;
  if (intent.action === "SUPPLY") {
    const at = view.snapshot.positions.find((p) => p.pool === intent.pool && p.asset === index);
    const value = (b: bigint) => (b * at!.rate) / RATE_SCALE;
    const gain = at ? value(at.bTokens + (amount * RATE_SCALE) / at.rate) - value(at.bTokens) : 0n;
    minEffect = gain > ROUNDING ? gain - ROUNDING : 1n;
  }
  const deadline = [view.now + BigInt(ticketSeconds), params.expiresAt, params.agentExpiresAt].reduce((a, b) => (b < a ? b : a));
  return {
    schemaVersion: 1, action: intent.action, networkId, vault: group.addresses.vault, mandateHash: hash, epoch, agent: params.agent,
    asset: index === 0 ? params.usdc : params.xlm, pool: intent.pool, amount: String(amount), minEffect: String(minEffect),
    nonce: contentHash({ state: view.stateHash, intent, attempt }), deadline: String(deadline),
  };
}

const units = (atoms: bigint): string => {
  if (atoms < 0n) return `-${units(-atoms)}`;
  const part = (atoms % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
  return `${atoms / 10_000_000n}${part ? `.${part}` : ""}`;
};
const heldText = (expected: string, seen: string) => `A move of the lending agent did not turn out as expected. Expected: ${expected}. Seen: ${seen}. `
  + "The agent will lend nothing more for this group. Everyone can still leave with their share.";

const jsonSafe = (value: unknown) => JSON.parse(JSON.stringify(value, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v))) as unknown;

export function createAssetAgent(config: AssetAgentConfig) {
  const { pool, client, planner } = config;
  const store = createExecutionStore(pool);
  const passphrase = client.network.passphrase;
  const agent = config.agent.publicKey();
  const source = config.source.publicKey();
  const log = config.log ?? (() => {});
  const ticketSeconds = config.ticketSeconds ?? 300;
  const retryAfter = config.retryAfterSeconds ?? 60;
  const limits = config.limits ?? DEFAULT_LIMITS;
  const rest = config.restSeconds ?? 3600;
  const review = config.review ?? reviewPool;
  const maxMoves = config.maxMovesPerDay ?? MAX_MOVES_PER_DAY;

  /**
   * What may be done with a pool now. A review that fails or does not answer in time is NO_NEW: it never stands in the
   * way of bringing money back. A pool left within the last day is NO_NEW however well it looks now.
   */
  async function verdictOf(target: string, token: string): Promise<PoolReview["verdict"]> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("review timed out")), config.reviewTimeoutMs ?? REVIEW_TIMEOUT_MS); });
    const seen = await Promise.race([review(client, target, token), late]).then((r) => r.verdict, () => {
      log(`pool ${target} could not be reviewed`);
      return "NO_NEW" as const;
    }).finally(() => clearTimeout(timer));
    if (seen === "LEAVE") {
      await pool.query("INSERT INTO lending_pool_left (pool) VALUES ($1) ON CONFLICT (pool) DO UPDATE SET left_at = now()", [target]);
    }
    if (seen !== "OK") return seen;
    const left = await pool.query("SELECT 1 FROM lending_pool_left WHERE pool = $1 AND left_at > now() - make_interval(secs => $2)", [target, POOL_LEFT_HOLD_SECONDS]);
    return left.rowCount ? "NO_NEW" : "OK";
  }

  const movesUsed = async (groupId: string) => (await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM executions WHERE group_id = $1 AND kind = $2 AND state <> 'REJECTED' AND updated_at > now() - interval '1 day'`,
    [groupId, ASSET_AGENT_KIND])).rows[0]!.n >= maxMoves;
  const reservation = (groupId: string) => (feeStroops: bigint): Reservation => ({
    feeStroops,
    scopes: [{ kind: "ACCOUNT", id: `asset-agent:${groupId}`, ...limits.perGroup }, { kind: "GLOBAL", id: "asset-agent", ...limits.global }],
  });
  const latest = async () => {
    const ledger = await (await client.rpc()).getLatestLedger();
    return { sequence: ledger.sequence, time: BigInt(ledger.closeTime) };
  };

  /** The group a row belongs to. The pipeline also settles other rows of this source, so it is never assumed. */
  async function groupOf(executionId: string): Promise<AssetGroup> {
    const { rows } = await pool.query<{ group_id: string }>("SELECT group_id FROM executions WHERE id = $1", [executionId]);
    const group = rows[0] ? await findGroup(pool, rows[0].group_id) : null;
    // Not a Refusal: a row this agent cannot judge is left as it is.
    if (!group) throw new Error("execution of no asset group");
    return group;
  }

  /** Proves an execute by its return value and the authority's nonce record. */
  async function verifyEffect(record: ExecutionRecord) {
    const value = record.effect?.returnValue;
    const measured = typeof value === "string" ? (scValToNative(xdr.ScVal.fromXdr(value, "base64")) as unknown) : null;
    if (record.kind === ASSET_LEASE_KIND) return { ok: typeof measured === "bigint", effect: {} };
    // The signed bytes are dropped once a row is confirmed. The key signs only the ticket made from this plan.
    const { plan } = await storedPlan(record);
    const consumed = await nonceUsed(client, (await groupOf(record.id)).addresses.authority, agent, plan.nonce, Number(record.effect?.ledger ?? 0));
    return {
      ok: typeof measured === "bigint" && measured >= plan.minEffect && consumed,
      effect: { vaultEffect: typeof measured === "bigint" ? measured.toString() : null, nonceConsumed: consumed },
    };
  }

  /** Without signers it can only look up. */
  function pipelineFor(group: AssetGroup, signers?: ReturnType<typeof guardedSigners>) {
    const refuse = async (): Promise<never> => { throw new Refusal("SIGN_REFUSED", { field: "admission" }); };
    return createPipeline({
      client, store, verifyEffect, reservation: reservation(group.groupId),
      envelopeSigner: signers?.envelope ?? { publicKey: source, signEnvelope: refuse },
      authSigners: signers ? [signers.auth] : [],
      ...(config.poll ? { poll: config.poll } : {}),
      ...(config.checkpoint ? { checkpoint: config.checkpoint } : {}),
    });
  }

  const ownRows = async (group: AssetGroup, where: string) => (await pool.query<{ id: string }>(
    `SELECT id FROM executions WHERE group_id = $1 AND kind = $2 AND action_key LIKE $3 AND ${where} ORDER BY updated_at`,
    [group.groupId, ASSET_AGENT_KIND, `asset-agent:${group.addresses.vault}:%`])).rows.map((r) => r.id);
  const UNFINISHED = `(state IN ('PROPOSED','VALIDATED','RESERVED','SIMULATED','SIGNED_PERSISTED','SUBMITTED','UNKNOWN') OR (state = 'CONFIRMED' AND denial_code IS NULL))`;

  /**
   * By hash first. If that cannot decide and the envelope's time bound has passed, the authority's nonce record does:
   * unused means these bytes had no effect and never can.
   */
  async function resolveInFlight(group: AssetGroup, record: ExecutionRecord): Promise<ExecutionRecord> {
    // Before the lookup may close it as not included: a used nonce means it was, whatever the answering node says.
    const settled = await store.withLane(record.expected.source as string, async () => {
      const current = await store.get(record.id);
      if (!IN_FLIGHT.includes(current.state)) return null;
      const now = await latest();
      if (now.time <= BigInt(current.validUntil!)) return null;
      if (!(await nonceUsed(client, group.addresses.authority, agent, (await storedPlan(current)).plan.nonce, now.sequence))) return null;
      const receipt = await (await client.rpc()).getTransaction(current.txHash!);
      return receipt.status === rpc.Api.GetTransactionStatus.NOT_FOUND
        ? store.transition(current.id, current.version, "CONFIRMED", { denialCode: "CONFIRMED_BY_NONCE" }) : null;
    });
    if (settled) return settled;
    const found = await pipelineFor(group).reconcileById(record.id);
    if (!IN_FLIGHT.includes(found.state)) return found;
    return store.withLane(found.expected.source as string, async () => {
      const current = await store.get(found.id);
      if (!IN_FLIGHT.includes(current.state)) return current;
      const now = await latest();
      if (now.time <= BigInt(current.validUntil!)) return current;
      return (await nonceUsed(client, group.addresses.authority, agent, (await storedPlan(current)).plan.nonce, now.sequence))
        ? store.transition(current.id, current.version, "CONFIRMED", { denialCode: "CONFIRMED_BY_NONCE" })
        : store.transition(current.id, current.version, "FAILED", { denialCode: "EXPIRED_NONCE_UNUSED" });
    });
  }

  /** Closes a row that was never sent. */
  async function refuseRow(seen: ExecutionRecord, error: Refusal): Promise<ExecutionRecord> {
    return store.withLane(source, async () => {
      const now = await store.get(seen.id);
      if (!OPEN_UNSENT.includes(now.state)) return now;
      log(`asset agent execution ${now.id} refused ${error.code}`);
      return store.transition(now.id, now.version, now.state === "SIGNED_PERSISTED" ? "FAILED" : "REJECTED",
        { denialCode: error.code, effect: error.detail });
    });
  }

  /** The service's accounts must hold no part of the group. */
  function assertOwnMoney(view: GroupView): void {
    const members = [...view.mandate.params.members, ...view.snapshot.holders];
    if (members.includes(source) || members.includes(agent)) throw new Refusal("SIGN_REFUSED", { field: "source" });
  }

  const event = (db: { query: Pool["query"] }, groupId: string, kind: "PLAN_PROPOSED" | "PLAN_DENIED", planId: string, verdict: string, reasons: readonly string[]) =>
    db.query("SELECT append_system_event($1, $2, $3::jsonb, $4)",
      [groupId, kind, JSON.stringify({ runId: planId, verdict, reasons }), `asset-plan:${planId}`]);

  async function propose(group: AssetGroup): Promise<AgentResult> {
    const open = await ownRows(group, UNFINISHED);
    if (open[0]) return { outcome: "BUSY", executionId: open[0] };
    const { rows: recent } = await pool.query<{ failed: number; recent: boolean }>(
      `SELECT count(*)::int AS failed, COALESCE(max(updated_at) > now() - make_interval(secs => $2), false) AS recent
         FROM executions WHERE group_id = $1 AND kind = 'ASSET_AGENT' AND state IN ('REJECTED','FAILED')`, [group.groupId, retryAfter]);
    if (recent[0]!.recent) return { outcome: "BACKING_OFF" };

    const view = await readGroupView(client, group);
    if (view.mandate.params.agent !== agent) return { outcome: "NOT_THIS_AGENT" };
    if (stopped(view)) return { outcome: "STOPPED" };
    assertOwnMoney(view);

    const { rows: moved } = await pool.query<{ lately: boolean }>(
      `SELECT COALESCE(max(updated_at) > now() - make_interval(secs => $2), false) AS lately
         FROM executions WHERE group_id = $1 AND kind = 'ASSET_AGENT' AND state IN ('CONFIRMED','RECONCILED')`, [group.groupId, rest]);
    const verdicts = new Map(await Promise.all(view.mandate.params.pools.map(async (p) => [
      `${p.pool}/${p.asset}`, await verdictOf(p.pool, p.asset === 0 ? group.usdc : group.xlm),
    ] as const)));
    const spent = await movesUsed(group.groupId);
    const parsed = IntentSchema.safeParse(await planner.propose(plannerInput(view, verdicts, !moved[0]!.lately, !spent)));
    if (parsed.success && parsed.data.action === "HOLD") return { outcome: "HOLD" };
    let raw: ReturnType<typeof planOf> | null = null;
    let decision: AssetDecision | null = null;
    let reasons: readonly string[] = ["PLAN_INVALID"];
    if (parsed.success) {
      const intent = parsed.data as Exclude<Intent, { action: "HOLD" }>;
      // The dollar and the euro share a slot, so a plan naming the wrong one of the two is not read as the other.
      const wrongCoin = intent.asset !== "XLM" && (intent.asset === "EURC") !== (view.mandate.params.mode === "EURC_ONLY");
      raw = planOf(group, view, intent, recent[0]!.failed, ticketSeconds, client.network.networkId);
      decision = evaluateAssetAction(parseAssetAction(raw), view.mandate, view.snapshot, view.now);
      reasons = decision.verdict === "DENY" ? [...decision.reasons] : [];
      if (wrongCoin) reasons = ["PLAN_INVALID", ...reasons];
      // A position whose value fell is taken out, never added to, until the group has looked.
      if (intent.action === "SUPPLY" && (await quarantined(group))) reasons = ["GROUP_QUARANTINED", ...reasons];
      if (intent.action === "SUPPLY" && !(await priced(group))) reasons = ["PRICE_UNREADABLE", ...reasons];
      if (intent.action === "SUPPLY" && spent) reasons = ["DAILY_MOVE_LIMIT", ...reasons];
      if (intent.action === "SUPPLY") {
        // A pool the terms do not name is refused by the kernel already.
        const unpinned = await supplyRefusal(
          group, view.mandate.params.pools.some((p) => p.pool === intent.pool) ? intent.pool : null, slotOf(intent.asset) === 0 ? group.usdc : group.xlm);
        if (unpinned) reasons = [unpinned, ...reasons];
      }
    }
    const allowed = raw !== null && reasons.length === 0;
    const planId = allowed ? contentHash(raw) : contentHash({ group: group.groupId, state: view.stateHash, answer: parsed.success ? parsed.data : null, reasons });
    const snapshotId = contentHash({ state: view.stateHash, ledgerFrom: view.ledgerFrom, ledgerTo: view.ledgerTo, now: view.now });

    return withTransaction(pool, async (db) => {
      await putSnapshot(db, {
        id: snapshotId, schemaVersion: 1, ledgerFrom: view.ledgerFrom, ledgerTo: view.ledgerTo, quality: "OK",
        body: jsonSafe({ mandateHash: view.mandate.hash, epoch: view.mandate.epoch, snapshot: view.snapshot }),
      });
      const inserted = await db.query(
        `INSERT INTO plans (id, group_id, snapshot_id, mandate_hash, decision, reasons, body) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (id) DO NOTHING`,
        [planId, group.groupId, snapshotId, view.mandate.hash, allowed ? "ALLOW" : "DENY", reasons, JSON.stringify(raw ?? {})]);
      if (inserted.rowCount) await event(db, group.groupId, allowed ? "PLAN_PROPOSED" : "PLAN_DENIED", planId, allowed ? "ALLOW" : "DENY", reasons);
      if (!allowed) return { outcome: "DENIED" as const, planId, reasons };
      const actionKey = actionKeyOf(parseAssetAction(raw));
      await db.query(
        `INSERT INTO executions (id, action_key, group_id, plan_id, kind, state, ticket_hash, expected) VALUES ($1,$2,$3,$4,$5,'PROPOSED',$4,$6)
           ON CONFLICT (action_key) DO NOTHING`,
        [randomUUID(), actionKey, group.groupId, planId, ASSET_AGENT_KIND, JSON.stringify({ request: { planId } })]);
      const { rows } = await db.query<{ id: string }>("SELECT id FROM executions WHERE action_key = $1", [actionKey]);
      return { outcome: "QUEUED" as const, executionId: rows[0]!.id };
    });
  }

  /** A mismatch holds new risk until an operator has looked at that very move (apps/api/src/agent-hold). */
  const quarantined = async (group: AssetGroup) =>
    Boolean((await pool.query(
      `SELECT 1 FROM executions e WHERE group_id = $1 AND kind = $2 AND denial_code = 'POSTCONDITION_MISMATCH'
         AND NOT EXISTS (SELECT 1 FROM agent_hold_reviews r WHERE r.execution_id = e.id) LIMIT 1`,
      [group.groupId, ASSET_AGENT_KIND])).rowCount);

  /** Tells the group once about each move that did not turn out as expected. Never stops the agent: it may have to bring lent money back. */
  const tellHeld = (group: AssetGroup): Promise<void> =>
    writeHeld(group).catch(() => log(`group ${group.groupId} not yet told that its agent is held`));

  async function writeHeld(group: AssetGroup): Promise<void> {
    const { rows } = await pool.query<{ id: string; asset: string; min: string | null; observed: { vaultEffect?: string | null; nonceConsumed?: boolean } | null }>(
      `SELECT e.id, p.body->>'asset' AS asset, p.body->>'minEffect' AS min, e.effect->'observed' AS observed
         FROM executions e JOIN plans p ON p.id = e.plan_id AND p.group_id = e.group_id
        WHERE e.group_id = $1 AND e.kind = $2 AND e.denial_code = 'POSTCONDITION_MISMATCH'
          AND NOT EXISTS (SELECT 1 FROM chat_events c WHERE c.group_id = e.group_id AND c.actor = 'system' AND c.client_key = 'agent-held:' || e.id)`,
      [group.groupId, ASSET_AGENT_KIND]);
    for (const row of rows) {
      const name = row.asset !== group.usdc ? "XLM" : group.mode === "EURC_ONLY" ? "EURC" : "USDC";
      const expected = row.min === null ? "an amount that was not recorded" : `at least ${units(BigInt(row.min))} ${name}`;
      const seen = !row.observed ? "the network recorded the move as failed"
        : `${row.observed.vaultEffect == null ? "no amount could be read back" : `${units(BigInt(row.observed.vaultEffect))} ${name}`}`
          + (row.observed.nonceConsumed === false ? ", and the permission for the move was not marked as used" : "");
      await pool.query("SELECT append_system_event($1, 'RISK_ALERT', $2::jsonb, $3)", [group.groupId,
        JSON.stringify({ text: heldText(expected, seen), expected, seen }), `agent-held:${row.id}`]);
    }
  }

  /** A two-asset group takes on no new position while its vault cannot price one asset in the other. */
  const priced = async (group: AssetGroup) =>
    group.mode !== "MIXED" || chainReads.readPrice(client, group.addresses.vault).then(() => true, () => false);

  /**
   * Money is lent only by a vault that reads the pinned price sources, to a pool that runs the pinned code and passes its
   * review now. Bringing money back asks none of this.
   */
  async function supplyRefusal(
    group: AssetGroup, target: string | null, token: string,
  ): Promise<"PRICE_SOURCES_DIFFER" | "POOL_NOT_PINNED" | "POOL_FAILED_REVIEW" | null> {
    const refused = (check: Promise<void>) => check.then(() => false, (error: unknown) => {
      if (error instanceof Refusal && error.code === "CAPABILITY_UNAVAILABLE") return true;
      throw error;
    });
    if (await refused(verifySources(client, group, config.oracle ?? PINNED_ORACLE))) return "PRICE_SOURCES_DIFFER";
    if (!target) return null;
    if (await refused(verifyPools(client, [{ pool: target }]))) return "POOL_NOT_PINNED";
    return (await verdictOf(target, token)) === "OK" ? null : "POOL_FAILED_REVIEW";
  }

  /** The stored plan of a row, as it was checked. */
  async function storedPlan(record: ExecutionRecord) {
    const { rows } = await pool.query<{ id: string; decision: string; snapshot_id: string; body: unknown; ledger_to: string }>(
      `SELECT p.id, p.decision, p.snapshot_id, p.body, s.ledger_to FROM executions e JOIN plans p ON p.id = e.plan_id AND p.group_id = e.group_id
         JOIN snapshots s ON s.id = p.snapshot_id WHERE e.id = $1`, [record.id]);
    const row = rows[0];
    if (!row || row.decision !== "ALLOW") throw new Refusal("NOT_KERNEL_ALLOWED");
    if (contentHash(row.body) !== row.id) throw new Refusal("PLAN_TAMPERED");
    const plan = parseAssetAction(row.body);
    if (record.actionKey !== actionKeyOf(plan)) throw new Refusal("ACTION_KEY_CONFLICT", { actionKey: record.actionKey });
    return { plan, raw: row.body, planId: row.id, snapshotId: row.snapshot_id, ledgerTo: Number(row.ledger_to) };
  }

  /** The terms the ticket was made under are still the ones in force, and nothing stopped the agent. */
  const stillAllowed = (group: AssetGroup, hash: string, epoch: number) => async () => {
    const active = await chainReads.readActive(client, group.addresses.mandate);
    if (!active || active.hash !== hash || active.epoch !== epoch) throw new Refusal("TERMS_REPLACED");
    if (active.paused) throw new Refusal("PAUSED");
    if (active.agentRevoked) throw new Refusal("AGENT_REVOKED");
    const now = (await latest()).time;
    if (now >= active.params.expiresAt || now >= active.params.agentExpiresAt) throw new Refusal("EXPIRED");
  };

  /** Opens the root lease of one asset for this epoch. What it may do is set by the contract from the terms. */
  async function openLease(group: AssetGroup, view: GroupView, asset: 0 | 1): Promise<bigint> {
    const { hash, epoch } = view.mandate;
    const authority = group.addresses.authority;
    const prefix = `asset-lease:${authority}:${epoch}:${asset}:`;
    const failed = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM executions WHERE action_key LIKE $1 AND state IN ('REJECTED','FAILED')", [`${prefix}%`]);
    const call = { contract: authority, fn: "open_root", args: [Address.fromString(agent).toScVal(), xdr.ScVal.scvU32(asset)] };
    const signers = guardedSigners({ agent: config.agent, source: config.source, passphrase, contract: authority, fn: "open_root", args: call.args, stillAllowed: stillAllowed(group, hash, epoch) });
    const record = await pipelineFor(group, signers).run({
      actionKey: `${prefix}${failed.rows[0]!.n}`, kind: ASSET_LEASE_KIND, groupId: group.groupId, source, call,
      auth: [{ address: agent, invocation: call }], maxFeeStroops: config.maxFeeStroops,
    });
    const value = record.effect?.returnValue;
    if (IN_FLIGHT.includes(record.state)) throw new Refusal("SEQUENCE_LANE_BUSY", { executionId: record.id });
    if ((record.state !== "CONFIRMED" && record.state !== "RECONCILED") || typeof value !== "string") throw new Refusal(record.denialCode === "PAUSED" ? "PAUSED" : "NO_LEASE");
    return scValToNative(xdr.ScVal.fromXdr(value, "base64")) as bigint;
  }

  /** Everything again, against the chain as it is now, before anything is signed. */
  async function send(group: AssetGroup, record: ExecutionRecord): Promise<ExecutionRecord> {
    try {
      const stored = await storedPlan(record);
      const { plan } = stored;
      const view = await readGroupView(client, group, stored.ledgerTo);
      if (plan.networkId !== client.network.networkId) throw new Refusal("NETWORK_MISMATCH");
      if (plan.agent !== agent) throw new Refusal("AGENT_MISMATCH");
      if (plan.mandateHash !== view.mandate.hash || plan.epoch !== view.mandate.epoch) throw new Refusal("TERMS_REPLACED");
      if (view.now >= plan.deadline) throw new Refusal("TICKET_EXPIRED");
      assertOwnMoney(view);
      if (plan.action === "SUPPLY" && (await quarantined(group))) throw new Refusal("GROUP_QUARANTINED");
      if (plan.action === "SUPPLY" && !(await priced(group))) throw new Refusal("READ_UNAVAILABLE", { field: "price" });
      if (plan.action === "SUPPLY") {
        const unpinned = await supplyRefusal(group, plan.pool, plan.asset);
        if (unpinned) {
          const field = { PRICE_SOURCES_DIFFER: "price_sources", POOL_NOT_PINNED: "pool_code", POOL_FAILED_REVIEW: "pool_review" }[unpinned];
          throw new Refusal("CAPABILITY_UNAVAILABLE", { field });
        }
      }
      if (await nonceUsed(client, group.addresses.authority, agent, plan.nonce)) throw new Refusal("NONCE_USED");
      const check = () => {
        const decision = evaluateAssetAction(plan, view.mandate, view.snapshot, view.now);
        if (decision.verdict !== "ALLOW") throw new Refusal("KERNEL_MISMATCH", { reasons: decision.reasons.join(",") });
      };
      check();
      const asset = plan.asset === view.mandate.params.usdc ? 0 : 1;
      let lease = view.leases[asset];
      if (lease === null) lease = await openLease(group, view, asset);
      const ticket = assetCalls.agentTicket(group, stored.raw, view.mandate, view.snapshot, view.now, { lease, snapshotHash: stored.snapshotId, planHash: stored.planId });
      const call = { contract: group.addresses.vault, fn: "execute", args: [ticket] };
      // The first run of a row completes what it expects; a later one must ask for the very same call.
      await pool.query(
        "UPDATE executions SET expected = expected || $2::jsonb WHERE id = $1 AND state = 'PROPOSED' AND NOT expected ? 'source'",
        [record.id, JSON.stringify(expectedOf(call))]);
      const signers = guardedSigners({ agent: config.agent, source: config.source, passphrase, contract: call.contract, fn: "execute", args: call.args, stillAllowed: stillAllowed(group, plan.mandateHash, plan.epoch) });
      return await pipelineFor(group, signers).run({
        actionKey: record.actionKey, kind: ASSET_AGENT_KIND, groupId: group.groupId, planId: stored.planId, source, call,
        auth: [{ address: agent, invocation: call }], maxFeeStroops: config.maxFeeStroops,
        ttlSeconds: Math.min(120, Number(plan.deadline - view.now)),
      });
    } catch (error) {
      if (!(error instanceof Refusal) || TRANSIENT.includes(error.code)) throw error;
      return refuseRow(record, error);
    }
  }

  const expectedOf = (call: { contract: string; fn: string; args: xdr.ScVal[] }) => {
    const invocation = toWire(call);
    return { source, call: invocation, auth: [{ address: agent, invocation }] };
  };

  async function advance(group: AssetGroup, id: string): Promise<ExecutionRecord> {
    const record = await store.get(id);
    if (record.kind !== ASSET_AGENT_KIND || (await groupOf(id)).groupId !== group.groupId) throw new Refusal("NOT_AN_AGENT_EXECUTION", { executionId: id });
    if (IN_FLIGHT.includes(record.state)) return resolveInFlight(group, record);
    if (record.state === "CONFIRMED") return pipelineFor(group).reconcileById(id);
    if (!OPEN_UNSENT.includes(record.state)) return record;
    // Switched off, what was not sent is closed: it is not left to be sent later.
    if (!config.enabled) return refuseRow(record, new Refusal("AGENT_OFF"));
    return send(group, record);
  }

  const locked = <T>(group: AssetGroup, fn: () => Promise<T>) => withAdvisoryLock(pool, lockOf(group.addresses.vault), fn);

  /** Settles what is open, then plans and sends at most one action. */
  async function tick(group: AssetGroup): Promise<{ result: AgentResult; records: ExecutionRecord[] }> {
    return locked(group, async () => {
      const records: ExecutionRecord[] = [];
      for (const id of await ownRows(group, UNFINISHED)) records.push(await advance(group, id));
      // Confirmed by its nonce alone: the receipt is still read while a node keeps it, so a shortfall is not missed.
      for (const id of await ownRows(group, "state = 'CONFIRMED' AND denial_code = 'CONFIRMED_BY_NONCE' AND updated_at > now() - interval '7 days'")) {
        await pipelineFor(group).reconcileById(id).catch(() => log(`execution ${id} receipt not read`));
      }
      await tellHeld(group);
      if (!config.enabled) return { result: { outcome: "OFF" as const }, records };
      const result = await propose(group);
      if (result.outcome === "QUEUED") records.push(await advance(group, result.executionId));
      await tellHeld(group);
      return { result, records };
    });
  }

  return {
    tick,
    /** One pass over every ready group. A group that fails does not stop the others. */
    async tickAll(): Promise<void> {
      for (const group of await listReadyGroups(pool)) {
        try {
          const { records } = await tick(group);
          for (const r of records) log(`group ${group.groupId} asset agent ${r.state} ${r.txHash ?? r.denialCode ?? ""}`);
        } catch (error) {
          log(`group ${group.groupId} asset agent ${error instanceof Refusal ? error.code : "PROVIDER_ERROR"}`);
        }
      }
    },
    /** Plan only; nothing is signed. */
    plan: (group: AssetGroup): Promise<AgentResult> => (config.enabled ? locked(group, () => propose(group)) : Promise.resolve({ outcome: "OFF" })),
    execute: (group: AssetGroup, id: string) => locked(group, () => advance(group, id)),
  };
}

export type AssetAgent = ReturnType<typeof createAssetAgent>;