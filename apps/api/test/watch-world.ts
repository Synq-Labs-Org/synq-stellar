/**
 * Test only: made-up groups, members and a pretend chain, on a real database. Each test takes its own copy of one
 * migrated database, so no test sees another's groups, alerts or switches.
 */
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { readEvents } from "../../../packages/conversation/src/index.ts";
import { createPool, migrate, type Pool } from "../../../packages/ledger/src/index.ts";
import { testDatabaseUrl } from "../../../packages/ledger/test/url.ts";
import type { AssetGroup } from "../../../packages/asset-groups/src/index.ts";
import { createWatch, watchStatus, type GroupReading, type PoolNow, type WatchChain, type WatchOptions } from "../src/watch/index.ts";

const ADMIN = testDatabaseUrl();
export const UNIT = 10_000_000n;
export const POOL = `C${"P".repeat(55)}`;
export const USDC = `C${"U".repeat(55)}`;
export const XLM = `C${"X".repeat(55)}`;
export const CODE = "ab".repeat(32);
export const DAY = 86_400;
export const REVIEWED = [{ pool: POOL, name: "Made-up pool", coins: [USDC, XLM], codeHash: CODE }];

async function admin(sql: string): Promise<void> {
  const client = new pg.Client({ connectionString: ADMIN });
  await client.connect();
  try { await client.query(sql); } finally { await client.end(); }
}
const urlOf = (name: string) => { const url = new URL(ADMIN); url.pathname = `/${name}`; return url.href; };

export async function template(): Promise<{ name: string; drop(): Promise<void> }> {
  const name = `sync_watch_tpl_${randomBytes(6).toString("hex")}`;
  await admin(`CREATE DATABASE ${name}`);
  const pool = createPool(urlOf(name));
  await migrate(pool);
  await pool.end();
  return { name, drop: () => admin(`DROP DATABASE ${name} WITH (FORCE)`) };
}

export async function copyOf(tpl: string): Promise<{ pool: Pool; url: string; drop(): Promise<void> }> {
  const name = `sync_watch_${randomBytes(6).toString("hex")}`;
  await admin(`CREATE DATABASE ${name} TEMPLATE ${tpl}`);
  const pool = createPool(urlOf(name));
  return { pool, url: urlOf(name), async drop() { await pool.end(); await admin(`DROP DATABASE ${name} WITH (FORCE)`); } };
}

export interface MadeGroup { readonly id: string; readonly members: string[]; readonly names: string[] }

export async function makeGroup(pool: Pool, names: string[] = ["Ada", "Ben"], mode: AssetGroup["mode"] = "USDC_ONLY"): Promise<MadeGroup> {
  const id = randomUUID();
  const members: string[] = [];
  for (const name of names) {
    const user = randomUUID();
    await pool.query("INSERT INTO users (id, display_name, network_id) VALUES ($1, $2, $3)", [user, name, "00".repeat(32)]);
    members.push(user);
  }
  await pool.query("INSERT INTO groups (id, chain_group_id, name, created_by) VALUES ($1, $2, $3, $4)", [id, randomBytes(32).toString("hex"), "Trip", members[0]]);
  for (const [i, user] of members.entries()) {
    await pool.query("INSERT INTO memberships (group_id, user_id, role, status) VALUES ($1, $2, $3, 'ACTIVE')", [id, user, i === 0 ? "CREATOR" : "MEMBER"]);
  }
  const contract = () => `C${[...randomBytes(55)].map((b) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"[b % 32]).join("")}`;
  await pool.query(
    `INSERT INTO asset_groups (group_id, mode, base_asset, interface_version, registry_version, usdc, xlm, founders, priced_allowed,
       mandate, authority, vault, mandate_wasm, authority_wasm, vault_wasm, created_by, ready_at)
     VALUES ($1,$2,$3,1,1,$4,$5,$6,false,$7,$8,$9,$10,$11,$12,$13,now())`,
    [id, mode, mode === "XLM_ONLY" ? "XLM" : "USDC", USDC, XLM, [`G${"A".repeat(55)}`], contract(), contract(), contract(),
      "01".repeat(32), "02".repeat(32), "03".repeat(32), members[0]]);
  return { id, members, names };
}

/** A group whose rules are in force and fine: nothing about it needs anybody. */
export function quiet(now: number, over: Partial<GroupReading> = {}): Omit<GroupReading, "ledger" | "closeSecs"> {
  return {
    active: {
      hash: "aa".repeat(32), paused: false, agentRevoked: false, expiresAt: now + 90 * DAY, agentExpiresAt: now + 90 * DAY,
      reserveBps: [2000, 2000], pools: [{ pool: POOL, asset: 0 }],
    },
    proposal: null, totalShares: 1000n * UNIT,
    free: [300n * UNIT, 0n], earmarked: [0n, 0n], held: [1000n * UNIT, 0n],
    positions: [{ pool: POOL, asset: 0, part: 700n * UNIT }],
    ...over,
  };
}
type State = ReturnType<typeof quiet>;

export class PretendChain implements WatchChain {
  ledger = 1_000_000;
  /** Seconds. */
  time: number;
  readonly states = new Map<string, State | "FAILS" | "HANGS">();
  down = false;
  reads = 0;
  poolNow: PoolNow | "FAILS" = { codeHash: CODE, status: 1, enabled: { [USDC]: true, [XLM]: true } };
  poolReads = 0;
  /** A reading of its own ledger, for a node that is behind. */
  behind = 0;
  delayMs = 0;
  constructor(start: number) { this.time = start; }
  async latest() {
    if (this.down) throw new Error("PRETEND node unreachable");
    return { ledger: this.ledger, closeSecs: this.time };
  }
  async group(group: AssetGroup): Promise<GroupReading> {
    this.reads++;
    const state = this.states.get(group.groupId) ?? quiet(this.time);
    if (this.delayMs) await new Promise((done) => setTimeout(done, this.delayMs));
    if (this.down || state === "FAILS") throw new Error("PRETEND read failed");
    if (state === "HANGS") return new Promise(() => {});
    return { ...state, ledger: this.ledger - this.behind, closeSecs: this.time - this.behind * 5 };
  }
  async pool(): Promise<PoolNow> {
    this.poolReads++;
    if (this.down || this.poolNow === "FAILS") throw new Error("PRETEND read failed");
    return this.poolNow;
  }
}

export async function world(tpl: string, options: Partial<WatchOptions> = {}) {
  const db = await copyOf(tpl);
  const start = Math.floor(Date.now() / 1000);
  const chain = new PretendChain(start);
  const logs: string[] = [];
  const clock = { now: start };
  const make = (more: Partial<WatchOptions> = {}) => createWatch({
    pool: db.pool, chain, reviewed: REVIEWED, now: async () => clock.now, log: (line) => logs.push(line), ...options, ...more,
  });
  const watch = make();
  /** Everything moves on by a minute, then one round. */
  const tick = async (secs = 60) => {
    clock.now += secs;
    chain.time += secs;
    chain.ledger += Math.max(1, Math.floor(secs / 5));
    return watch.round();
  };
  const on = async (...scopes: string[]) => {
    for (const scope of ["ALL", ...scopes]) {
      await db.pool.query(
        "INSERT INTO watch_switches (scope, is_on) VALUES ($1, true) ON CONFLICT (scope) DO UPDATE SET is_on = true", [scope]);
    }
  };
  const off = (scope: string) => db.pool.query("UPDATE watch_switches SET is_on = false WHERE scope = $1", [scope]);
  const cards = async (group: MadeGroup, by = group.members[0]!) =>
    (await readEvents(db.pool, by, group.id, { limit: 500 })).events.filter((e) => e.kind === "WATCH_ALERT" || e.kind === "RISK_ALERT");
  /** Two rows of the recorder, a minute apart, the newer one of now. */
  const poolRows = async (over: Record<string, unknown> = {}, coin = USDC) => {
    for (const ago of [60, 0]) {
      const row = {
        network: "TEST", pool: POOL, code_hash: CODE, coin, first_ledger: 1, ledger: chain.ledger - ago / 5,
        observed_at: new Date((clock.now - ago) * 1000), status: 1, enabled: true, util_bps: 5000, free_atoms: String(10_000n * UNIT),
        backstop_ok: true, raw_hash: randomBytes(32).toString("hex"), ...over,
      };
      const keys = Object.keys(row);
      await db.pool.query(
        `INSERT INTO pool_snapshots (${keys.join(",")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(",")}) ON CONFLICT DO NOTHING`,
        Object.values(row));
    }
  };
  const worker = (service: string, ago: number, staleAfter = 180) => db.pool.query(
    `INSERT INTO worker_passes (service, finished_at, stale_after_secs) VALUES ($1, to_timestamp($2), $3)
     ON CONFLICT (service) DO UPDATE SET finished_at = EXCLUDED.finished_at, stale_after_secs = EXCLUDED.stale_after_secs`,
    [service, clock.now - ago, staleAfter]);
  const hex = () => randomBytes(32).toString("hex");
  /** A plan the planner refused, written as the agent writes it: the same refusal twice keeps one row. */
  const deny = async (group: MadeGroup, id = hex(), reasons = ["PERIOD_LIMIT_EXCEEDED"]) => {
    const snapshot = hex();
    await db.pool.query("INSERT INTO snapshots (id, schema_version, ledger_from, ledger_to, quality, body) VALUES ($1,1,1,1,'OK','{}')", [snapshot]);
    await db.pool.query(
      "INSERT INTO plans (id, group_id, snapshot_id, mandate_hash, decision, reasons, body) VALUES ($1,$2,$3,$4,'DENY',$5,'{}') ON CONFLICT (id) DO NOTHING",
      [id, group.id, snapshot, hex(), reasons]);
  };
  /** A move of the lending agent and how it ended. */
  const move = async (group: MadeGroup, state: string, denial: string | null = null, effect: unknown = null) => {
    const snapshot = hex();
    const plan = hex();
    const id = randomUUID();
    await db.pool.query("INSERT INTO snapshots (id, schema_version, ledger_from, ledger_to, quality, body) VALUES ($1,1,1,1,'OK','{}')", [snapshot]);
    await db.pool.query(
      "INSERT INTO plans (id, group_id, snapshot_id, mandate_hash, decision, reasons, body) VALUES ($1,$2,$3,$4,'ALLOW','{}',$5)",
      [plan, group.id, snapshot, hex(), JSON.stringify({ action: "SUPPLY", asset: USDC, minEffect: String(50n * UNIT) })]);
    await db.pool.query(
      `INSERT INTO executions (id, action_key, group_id, plan_id, kind, state, denial_code, expected, effect)
       VALUES ($1,$2,$3,$4,'ASSET_AGENT',$5,$6,'{}',$7)`, [id, hex(), group.id, plan, state, denial, effect === null ? null : JSON.stringify(effect)]);
    return id;
  };
  const notices = async () => (await watchStatus(db.pool)).notices.map((n) => n.words);
  return { db, pool: db.pool, chain, clock, watch, make, tick, on, off, cards, poolRows, worker, logs, deny, move, notices };
}
export type World = Awaited<ReturnType<typeof world>>;
