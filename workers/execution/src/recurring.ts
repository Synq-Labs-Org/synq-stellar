/**
 * Recurring buys in the execution worker: the DCA workflow of packages/dca over the group-vault ports, sending through
 * this worker's own processor. Nothing here signs: a slot becomes a kernel-allowed ticket in the outbox, and the same
 * processor that sends every agent ticket sends it.
 */
import { rpc, scValToNative, nativeToScVal, Address } from "@stellar/stellar-sdk";
import { readContract, readContractIdentity, type ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { sha256Hex, type Lease } from "@sync-stellar/kernel";
import { readActive, verifiedContracts, type Pool, type WasmPins } from "@sync-stellar/ledger";
import { readPeriodSpent, readPositionValue, readValuation } from "../../../apps/api/src/chain-reads.ts";
import { mandateOf } from "../../../apps/api/src/facts.ts";
import { venueFinder, type VenueConfig } from "../../../apps/api/src/recurring-venue.ts";
import { connectClient } from "../../workflow/src/client.ts";
import { createDcaActivities } from "../../../packages/dca/src/activities.ts";
import type { DcaPorts } from "../../../packages/dca/src/runner.ts";
import type { DcaSchedule } from "../../../packages/dca/src/schedule.ts";
import { createDcaWorker, DCA_TASK_QUEUE, startDca } from "../../../packages/dca/src/temporal.ts";
import { createVaultPorts, type VaultFacts, type VaultPortsDeps } from "../../../packages/dca/src/vault.ts";
import { buildSnapshot, decisionSnapshot, type GuardConfig, type Observation } from "../../../packages/intelligence/src/index.ts";
import { BPS, buildOrder, CHAINLINK, mulDivCeil, quote, readPool, readRate, REFLECTOR, valueOf, type OracleRate, type Pool as Reserves, type Route } from "../../../plugins/soroswap/src/index.ts";
import { recurringProblem } from "./recurring-hold.ts";

export type RecurringReads = Pick<VaultPortsDeps, "mandate" | "facts" | "quote" | "received">;

/**
 * The order of one purchase. `maxSlippageBps` is what the members approved: the least they get is the oracle's worth
 * less that much, pool fee included, or the venue's own floor where that is higher.
 */
export function boundedOrder(venue: string, route: Route, reserves: Reserves, rate: OracleRate, schedule: DcaSchedule, deadline: number, now: number) {
  const q = quote(route, reserves, rate, "ENTER", schedule.amountPerSlot);
  const order = buildOrder(venue, route, q, {
    maxSlippageBps: schedule.maxSlippageBps, maxImpactBps: schedule.maxImpactBps, maxAmount: schedule.amountPerSlot,
    deadline: BigInt(deadline), now: BigInt(now),
  });
  const floor = mulDivCeil(q.oracleOut, BPS - BigInt(schedule.maxSlippageBps), BPS);
  const minOut = floor > order.minOut ? floor : order.minOut;
  return { amount: order.amount, minOut, minEffect: valueOf(minOut, rate) };
}

export function recurringPorts(deps: {
  pool: Pool; agent: string; source: string; reads: RecurringReads; process: (executionId: string) => Promise<unknown>;
}): DcaPorts {
  const ports = createVaultPorts({ pool: deps.pool, agent: deps.agent, source: deps.source, process: deps.process, ...deps.reads });
  return { ...ports, blocked: (schedule) => recurringProblem(deps.pool, schedule.id) };
}

/** The reads of a live group: its own contracts, its configured venue, the pinned feeds and pool. */
export function chainReads(deps: { pool: Pool; client: ChainClient; pins: WasmPins; venues: readonly VenueConfig[] }): RecurringReads {
  const { pool, client } = deps;
  const find = venueFinder(client, deps.venues);

  async function group(groupId: string, venueAddress: string) {
    const contracts = await verifiedContracts(pool, client, deps.pins, groupId);
    const venue = await find(contracts.vault);
    if (!venue || venue.address !== venueAddress) throw new Refusal("VENUE_UNAVAILABLE", { venue: venueAddress });
    const active = await readActive(client, contracts.mandate);
    return { contracts, venue, mandate: active ? mandateOf(active) : null };
  }

  async function venueValue(vault: string, venue: string): Promise<bigint> {
    const position = (await readContract(client, vault, "venue_position", [Address.fromString(venue).toScVal()])).value as { held: bigint } | null | undefined;
    if (!position?.held) return 0n;
    return (await readContract(client, venue, "value", [nativeToScVal(position.held, { type: "i128" })])).value as bigint;
  }

  return {
    mandate: async (schedule) => {
      const contracts = await verifiedContracts(pool, client, deps.pins, schedule.groupId);
      const active = await readActive(client, contracts.mandate);
      return active ? mandateOf(active) : null;
    },

    async facts(schedule): Promise<VaultFacts> {
      const { contracts, venue, mandate } = await group(schedule.groupId, schedule.venue);
      if (!mandate || contracts.vault !== schedule.vault) throw new Refusal("VENUE_UNAVAILABLE", { venue: schedule.venue });
      const [valuation, positions, rate, code] = await Promise.all([
        readValuation(client, contracts.vault),
        Promise.all(mandate.params.pools.map(async (r) => ({
          pool: r.pool, value: r.pool === venue.address ? await venueValue(contracts.vault, r.pool) : await readPositionValue(client, contracts.vault, r.pool),
        }))),
        readRate(client), readContractIdentity(client, venue.address),
      ]);
      const latest = await (await client.rpc()).getLatestLedger();
      const now = { time: BigInt(latest.closeTime), ledger: latest.sequence };
      const periodSpent = await readPeriodSpent(client, contracts.authority, mandate.params.periodSecs, now.time);

      const observations: Observation[] = [
        { id: "contract:venue", kind: "CONTRACT", source: "soroswap", contract: venue.address, wasmHash: code.wasmHash, unit: "none", decimals: 0,
          value: null, ledger: latest.sequence, observedAt: rate.ledgerTime, feedTime: null, digest: sha256Hex(`${venue.address}:${code.wasmHash}`), quality: "OK" },
        ...rate.rounds.map((r): Observation => {
          const feed = r.source === "reflector" ? REFLECTOR : CHAINLINK;
          return { id: r.asset === "base" ? "price:USDC/USD" : "price:XLM/USD", kind: "PRICE", source: r.source, contract: feed.address, wasmHash: feed.wasmHash,
            unit: "USD", decimals: r.source === "reflector" ? 14 : CHAINLINK.decimals, value: r.price, ledger: r.ledger, observedAt: rate.ledgerTime,
            feedTime: r.timestamp, digest: sha256Hex(`${r.source}:${r.asset}:${r.price}:${r.timestamp}`), quality: "OK" };
        }),
      ];
      const market = buildSnapshot({ networkId: client.network.networkId, required: observations.map((o) => o.id), observations }, { maxLedgerSpread: 20 });
      const guard = (id: string, peg: boolean): GuardConfig => ({
        id, unit: "USD", sources: [{ source: "reflector", contract: REFLECTOR.address, decimals: 14 }, { source: "chainlink", contract: CHAINLINK.address, decimals: CHAINLINK.decimals }],
        maxAge: mandate.params.oracleMaxAge, maxDevBps: mandate.params.oracleMaxDevBps, maxFutureSkew: 60n, minSources: 2,
        peg: peg ? { atoms: 1n, decimals: 0, maxDevBps: mandate.params.oracleMaxDevBps } : null,
      });
      const snapshot = decisionSnapshot(market, [guard("price:USDC/USD", true), guard("price:XLM/USD", false)], 300n, now.time,
        [{ address: venue.address, wasmHash: venue.wasmHash }]);

      const root = await pool.query<{ lease_id: string }>("SELECT lease_id FROM group_leases WHERE group_id = $1 AND epoch = $2 AND mandate_hash = $3",
        [schedule.groupId, mandate.epoch, mandate.hash]);
      const lease: Lease[] = [];
      if (root.rows[0]) {
        const found = (await readContract(client, contracts.authority, "lease", [nativeToScVal(BigInt(root.rows[0].lease_id), { type: "u64" })])).value as Record<string, unknown> | null | undefined;
        if (found) {
          lease.push({
            id: found.id as bigint, parent: (found.parent ?? null) as bigint | null, depth: Number(found.depth), holder: found.holder as string,
            mandateHash: Buffer.from(found.mandate_hash as Uint8Array).toString("hex"), epoch: Number(found.epoch), actions: Number(found.actions),
            pools: found.pools as string[], maxAction: found.max_action as bigint, budget: found.budget as bigint, reserved: found.reserved as bigint,
            spent: found.spent as bigint, expiresAt: found.expires_at as bigint, revoked: found.revoked as boolean,
          });
        }
      }
      const body = JSON.parse(JSON.stringify(market, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v))) as unknown;
      return {
        mandate, lease, snapshot, now,
        record: { id: snapshot.hash, schemaVersion: 1, ledgerFrom: snapshot.ledgerFrom, ledgerTo: snapshot.ledgerTo, quality: "OK", body },
        vault: {
          networkId: client.network.networkId, vault: contracts.vault, idle: valuation.idle, positions, debt: valuation.debt,
          healthBps: valuation.debt === 0n ? 0xffffffff : null, pendingExitClaims: valuation.reserved_exits, periodSpent, usedNonces: [],
        },
      };
    },

    async quote(schedule, deadline) {
      const { venue } = await group(schedule.groupId, schedule.venue);
      const [reserves, rate] = await Promise.all([readPool(client, venue.route), readRate(client)]);
      return boundedOrder(venue.address, venue.route, reserves, rate, schedule, deadline, Math.floor(Date.now() / 1000));
    },

    /** Venue tokens the confirmed transaction moved from the venue to the vault, by its own transfer events. */
    async received(txHash, s) {
      const venue = deps.venues.find((v) => v.address === s.venue);
      const found = await ((await client.rpc()) as rpc.Server).getTransaction(txHash);
      if (!venue || found.status !== "SUCCESS") return null;
      const moved = (found.events?.contractEventsXdr ?? []).flat().flatMap((e) => {
        if (!e.contractId || Address.contract(Buffer.from(e.contractId.toXdr())).toString() !== venue.route.receipt) return [];
        const [name, from, to] = e.body.v0.topics.map((t) => scValToNative(t) as unknown);
        if (name !== "transfer" || from !== s.venue || to !== s.vault) return [];
        const data = scValToNative(e.body.v0.data) as bigint | { amount: bigint };
        return [typeof data === "bigint" ? data : data.amount];
      });
      return moved.length ? moved.reduce((a, b) => a + b, 0n) : null;
    },
  };
}

/** Schedules that may still buy, or still have a purchase to resolve, each get their one workflow. */
export async function scheduledBuys(pool: Pool): Promise<string[]> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT s.id FROM dca_schedules s JOIN recurring_buys b ON b.id::text = s.id
      WHERE s.status = 'ACTIVE' OR EXISTS (SELECT 1 FROM dca_slots d WHERE d.schedule_id = s.id AND d.state = 'CLAIMED')`);
  return rows.map((r) => r.id);
}

export async function runRecurring(options: {
  address: string; pool: Pool; agent: string; venues: readonly VenueConfig[]; ports: DcaPorts; log: (line: string) => void; taskQueue?: string;
}): Promise<{ stop(): Promise<void> }> {
  const { pool } = options;
  const taskQueue = options.taskQueue ?? DCA_TASK_QUEUE;
  const activities = createDcaActivities({ pool, ports: options.ports, now: () => Math.floor(Date.now() / 1000) });
  const { worker, close } = await createDcaWorker({ address: options.address, activities, taskQueue });
  const temporal = await connectClient(options.address);
  let stopping = false;
  const running = worker.run();
  // Seen again if the worker process is stopped by a signal, which ends `run`.
  void running.catch(() => options.log("recurring worker stopped PROVIDER_ERROR")).finally(() => { stopping = true; });
  const started = new Set<string>();
  const loop = (async () => {
    while (!stopping) {
      try {
        for (const venue of options.venues) {
          await pool.query(`INSERT INTO recurring_workers (venue, agent) VALUES ($1,$2)
            ON CONFLICT (venue) DO UPDATE SET agent = EXCLUDED.agent, seen_at = now()`, [venue.address, options.agent]);
        }
        for (const id of await scheduledBuys(pool)) {
          if (started.has(id)) continue;
          await startDca(temporal.client, id, taskQueue);
          started.add(id);
        }
      } catch (error) {
        options.log(`recurring chore failed ${error instanceof Refusal ? error.code : "PROVIDER_ERROR"}`);
      }
      await new Promise((done) => setTimeout(done, 1000));
    }
  })();
  return {
    async stop() {
      stopping = true;
      await loop;
      if (worker.getState() === "RUNNING") worker.shutdown();
      await running.catch(() => {});
      await temporal.close();
      await close();
    },
  };
}
