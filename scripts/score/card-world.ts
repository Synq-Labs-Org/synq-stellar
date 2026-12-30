/**
 * What the cases with look-ups switched on need beside the fixed world: rows in the collector's tables, a reviewed pool
 * with its figures, rules that can be read from their signed bytes, the drafts store, and a group of its own for each
 * case, so that what one case writes in the chat is read by no other. The first world is left as it is. Made-up data only.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { createDraftStore } from "../../apps/api/src/assistant/drafts/store.ts";
import { marketRecords } from "../../apps/api/src/assistant/market-records.ts";
import { NOTICE } from "../../apps/api/src/assistant/notice.ts";
import type { ToolPort } from "../../apps/api/src/assistant/port.ts";
import { createTools } from "../../apps/api/src/assistant/tools/index.ts";
import type { PoolReaders } from "../../apps/api/src/assistant/pools.ts";
import { createAccess } from "../../packages/assistant/src/postgres/index.ts";
import { createAssetMandateParams, encodeAssetParams } from "../../packages/mandate/src/index.ts";
import { KNOWN_COINS } from "../../packages/registry/src/known-coins.ts";
import { AQUARIUS_POOL, AQUARIUS_REVIEWED_ON } from "../../plugins/aquarius/src/pins.ts";
import { BLEND_ORACLE, BLEND_POOL, BLEND_REVIEWED_ON, CIRCLE_USDC, XLM } from "../../plugins/blend/src/pins.ts";
import type { ChatLine, PoolState } from "./types.ts";
import type { SeededWorld } from "./world.ts";

const UNIT = 10_000_000n;
const HASH = "ab".repeat(32);
/** As the fixed world names them. */
const POOL = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAFCT4";
const USDC_TOKEN = "CAGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAZTCD";
const XLM_TOKEN = "CAGQ2DINBUGQ2DINBUGQ2DINBUGQ2DINBUGQ2DINBUGQ2DINBUGQ242B";
const RULES_END = "2027-03-01T00:00:00.000Z";

/**
 * The real market as the collector would have written it. Every time is counted from the world's own clock, which stands
 * still for a whole run, so that nothing grows stale however long the run takes.
 */
async function seedMarketRows(pool: { query: (sql: string, params?: unknown[]) => Promise<unknown> }, now: Date): Promise<void> {
  const ago = (seconds: number) => new Date(now.getTime() - seconds * 1000).toISOString();
  const dayAgo = (days: number) => ago(days * 86_400).slice(0, 10);
  const xlm = KNOWN_COINS.find((c) => c.code === "XLM")!.id;
  const usdc = KNOWN_COINS.find((c) => c.code === "USDC")!;
  // 0.11762 and 0.9999 US dollars, with fourteen places.
  for (const [coin, value] of [[xlm, "11762000000000"], [usdc.id, "99990000000000"]]) {
    await pool.query(
      `INSERT INTO coin_prices (coin_id, network, source, value, decimals, source_at, ledger, rpc, state, raw_hash, led_by)
       VALUES ($1, 'MAIN', 'joined', $2, 14, $3, 1000, 'made-up', 'OK', $4, 'reflector')`, [coin, value, ago(120), HASH]);
  }
  for (const source of ["reflector", "redstone", "chainlink", "horizon", "mood"]) {
    await pool.query("INSERT INTO market_source_health (source, last_good_at, stale_after_secs) VALUES ($1, $2, 900)", [source, ago(120)]);
  }
  // 400 days ending yesterday: near 0.10 USDC, once 0.20 and once 0.08.
  for (let n = 1; n <= 400; n++) {
    const price = n === 100 ? 2_000_000 : n === 50 ? 800_000 : 1_000_000 + (n % 37) * 9_001;
    await pool.query(
      `INSERT INTO coin_days (coin_id, network, day, source, close, day_price, source_count, state, raw_hash)
       VALUES ($1, 'MAIN', $2, 'horizon-dex', $3, $3, 2, 'OK', $4)`, [xlm, dayAgo(n), price, HASH]);
  }
  const read = (coin: string, kind: string, state: string, detail: object | null, value: string | null) => pool.query(
    `INSERT INTO coin_reads (coin_id, network, kind, source, value, detail, read_at, state, raw_hash)
     VALUES ($1, 'MAIN', $2, 'made-up', $3, $4::jsonb, $5, $6, $7)`,
    [coin, kind, value, detail === null ? null : JSON.stringify(detail), ago(3_600), state, HASH]);
  await read(usdc.id, "ISSUER_FLAGS", "OK", usdc.flags, null);
  await read(usdc.id, "STELLAR_TOML", "OK", null, null);
  await read(xlm, "SUPPLY", "OK", null, "500018039052000000");
  for (const [n, value] of [[0, 71], [1, 64], [2, 55]] as const) {
    await pool.query("INSERT INTO mood_days (day, value, source, raw_hash) VALUES ($1, $2, 'alternative.me', $3)", [dayAgo(n), value, HASH]);
  }
}

/** The two test pools as made up here: 5000 USDC and 30000 XLM free to lend-and-take-back, and a swap pool beside it. */
function poolReaders(state: PoolState, now: Date): PoolReaders {
  const time = BigInt(Math.floor(now.getTime() / 1000)) - 5n;
  const down = async (): Promise<never> => { throw new Error("made up: the pool could not be read"); };
  if (state === "DOWN") return { blend: down, aquarius: down };
  const reserve = (address: string, supplied: bigint, free: bigint) => ({
    address, suppliedAtoms: supplied * UNIT, freeAtoms: free * UNIT, utilisation7: ((supplied - free) * UNIT) / supplied,
    supplyAprWad: 45n * 10n ** 15n,
  });
  return {
    blend: async () => ({
      address: BLEND_POOL.address, reviewedOn: BLEND_REVIEWED_ON, codeHash: BLEND_POOL.wasmHash, codeChanged: false, status: 0,
      stateWord: "active", admin: BLEND_POOL.admin, oracle: BLEND_ORACLE.address, oracleKind: "mock",
      backstop: { blnd: 1n, usdc: 1n, meetsMinimum: true, q4wPct: 500_000n },
      reserves: [reserve(CIRCLE_USDC, 8_000n, 5_000n), reserve(XLM, 40_000n, 30_000n)], ledgerTime: time,
    }),
    aquarius: async () => ({
      address: AQUARIUS_POOL, reviewedOn: AQUARIUS_REVIEWED_ON, codeChanged: false, codePending: false, reserve0: 1_000n * UNIT,
      reserve1: 8_000n * UNIT, feeBps: 30, admin: `C${"A".repeat(55)}`, killed: false, emergencyMode: state === "EMERGENCY",
      closeTime: time, offMarketBps: null,
    }),
  } as unknown as PoolReaders;
}

export interface CardWorld {
  /** Null: a case that is not about the pools. */
  toolsFor(pools: PoolState | null): ToolPort;
  /** A new "Flat 4B Fund" with the same members, money and rules, whose chat holds these lines and nothing else. */
  freshGroup(chat: readonly ChatLine[]): Promise<string>;
}

export async function seedCardWorld(pool: Parameters<typeof marketRecords>[0], world: SeededWorld): Promise<CardWorld> {
  const { users, groups, toolDeps, now } = world;
  await seedMarketRows(pool, now);
  const secs = (at: string) => BigInt(Math.floor(Date.parse(at) / 1000));
  const made = new Set<string>();
  const assetGroups = toolDeps.ports.assetGroups!;
  const service = assetGroups.service!;

  const limit = (maxAction: bigint) => ({
    maxAction: maxAction * UNIT, maxPeriodSpend: maxAction * 3n * UNIT, agentBudget: 5_000n * UNIT, minLiquidBps: 4_000,
    expenseMaxOp: 0n, expenseMaxPeriod: 0n,
  });
  // The signed bytes of the rules the fixed world shows in words: cash kept 40%, at most half to the pool.
  const signed = encodeAssetParams(createAssetMandateParams({
    version: 2, groupId: "01".repeat(32), networkId: "02".repeat(32),
    vault: "CAFAUCQKBIFAUCQKBIFAUCQKBIFAUCQKBIFAUCQKBIFAUCQKBIFAUTSM", authority: "CAFQWCYLBMFQWCYLBMFQWCYLBMFQWCYLBMFQWCYLBMFQWCYLBMFQX4KO",
    mode: "MIXED", usdc: USDC_TOKEN, xlm: XLM_TOKEN,
    members: ["GAUCQKBIFAUCQKBIFAUCQKBIFAUCQKBIFAUCQKBIFAUCQKBIFAUCQQFH", "GAUSSKJJFEUSSKJJFEUSSKJJFEUSSKJJFEUSSKJJFEUSSKJJFEUST75F"],
    assets: [limit(100n), limit(400n)],
    pools: [{ pool: POOL, asset: 0, wasmHash: "aa".repeat(32), maxExposureBps: 5_000 }],
    price: [{
      reflectorMaxAge: 600n, xlmMaxAge: 14_400n, usdcMaxAge: 90_000n, maxDivergenceBps: 200, haircutBps: 200,
      minRate: 10_000_000n, maxRate: 100_000_000n, op: { bps: 200, amount: 500n * UNIT }, member: { bps: 300, amount: 750n * UNIT },
      period: { bps: 500, amount: 1_000n * UNIT }, lifeBps: 1_500, xlmMinBps: 100, xlmMaxBps: 9_000,
    }],
    periodSecs: 86_400n, agent: "GBRWGY3DMNRWGY3DMNRWGY3DMNRWGY3DMNRWGY3DMNRWGY3DMNRWHOI2",
    agentExpiresAt: secs(RULES_END), approvalDeadline: secs(RULES_END) - 86_400n, expiresAt: secs(RULES_END), termsHash: "07".repeat(32),
  }));

  // A case's own group answers as the first flat does.
  const as = (groupId: string) => (made.has(groupId) ? groups.flat : groupId);
  const cardService = {
    ...service,
    balances: async (u: string, g: string) => ({ ...await service.balances(u, as(g)), groupId: g }),
    holders: (u: string, g: string) => service.holders(u, as(g)),
    withdrawals: (u: string, g: string) => service.withdrawals(u, as(g)),
    terms: async (u: string, g: string) => {
      const terms = await service.terms(u, as(g));
      return made.has(g) ? { ...terms, active: { ...terms.active!, paramsXdr: signed.xdrHex, hash: signed.hash } } : terms;
    },
    view: async (_u: string, g: string) => {
      if (!made.has(g)) throw new Error("unexpected group");
      return { mode: "MIXED", assets: [{ asset: "USDC", contract: USDC_TOKEN }, { asset: "XLM", contract: XLM_TOKEN }] };
    },
    reviewedPools: async (_u: string, g: string) => {
      if (!made.has(g)) throw new Error("unexpected group");
      return { coins: [{ asset: "USDC", pools: [{ pool: POOL, takesDeposits: true }] }, { asset: "XLM", pools: [] }] };
    },
  };

  // For the pool cases the group's lent money, of both coins, is in the reviewed lending pool.
  const inReviewedPool = {
    ...cardService,
    balances: async (u: string, g: string) => ({
      ...await cardService.balances(u, g),
      positions: [{ pool: BLEND_POOL.address, asset: "USDC" as const }, { pool: BLEND_POOL.address, asset: "XLM" as const }],
    }),
  };
  const toolsFor = (state: PoolState | null): ToolPort => createTools({
    ...toolDeps,
    ports: {
      ...toolDeps.ports,
      assetGroups: {
        ...assetGroups, holds: async (g: string) => made.has(g) || assetGroups.holds(g),
        service: (state === null ? cardService : inReviewedPool) as never,
      },
      swaps: { availability: async () => ({ status: "DISABLED" }) } as never,
    },
    records: marketRecords(pool),
    drafts: createDraftStore(pool),
    pools: poolReaders(state ?? "OPEN", now),
    // 4.5 percent a year, half lent out, 5000 USDC free.
    lending: async () => {
      if (state === "DOWN") throw new Error("made up: the pool could not be read");
      return { supplyAprWad: 45n * 10n ** 15n, freeAtoms: 5_000n * UNIT, utilisation7: 5_000_000n, status: 1, readAt: BigInt(Math.floor(now.getTime() / 1000)) };
    },
  });

  const access = createAccess(pool);
  return {
    toolsFor,
    async freshGroup(chat) {
      const id = randomUUID();
      await pool.query("INSERT INTO groups (id, chain_group_id, name, created_by) VALUES ($1, $2, 'Flat 4B Fund', $3)",
        [id, randomBytes(32).toString("hex"), users.asha]);
      for (const [actor, role] of [["asha", "CREATOR"], ["bruno", "MEMBER"], ["vikram", "MEMBER"]] as const) {
        await pool.query(
          "INSERT INTO memberships (group_id, user_id, role, status, joined_at) VALUES ($1, $2, $3, 'ACTIVE', now() - interval '30 days')",
          [id, users[actor], role]);
      }
      await access.allowGroup(id, true);
      await pool.query("INSERT INTO ai_switches (scope, scope_id, is_on, reason) VALUES ('GROUP', $1, true, 'MEMBER') ON CONFLICT DO NOTHING", [id]);
      for (const actor of ["asha", "bruno"] as const) await access.giveConsent(users[actor], id, NOTICE.version);
      await pool.query("UPDATE ai_consents SET granted_at = now() - interval '30 days' WHERE group_id = $1", [id]);
      let seq = 0;
      for (const line of [...chat].sort((a, b) => b.minutesAgo - a.minutesAgo)) {
        await pool.query(
          `INSERT INTO chat_events (id, group_id, seq, kind, actor, payload, occurred_at)
           VALUES ($1, $2, $3, 'MESSAGE', $4, jsonb_build_object('text', $5::text), $6)`,
          [randomUUID(), id, ++seq, users[line.who], line.text, new Date(now.getTime() - line.minutesAgo * 60_000).toISOString()]);
      }
      await pool.query("UPDATE groups SET next_seq = $2 WHERE id = $1", [id, seq + 1]);
      made.add(id);
      return id;
    },
  };
}
