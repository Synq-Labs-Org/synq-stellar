// LOCAL_UNIT fixtures. Every adapter here says origin FIXTURE; a LIVE-mode supervisor refuses them.
import { rulesPlanner, type PlannerModel } from "@sync-stellar/agent-runtime";
import { facts, NET, OTHER_POOL, POOL, VAULT } from "../../agent-runtime/test/fixtures.ts";
import {
  adapterSet, createSupervisorService, REQUIRED_SOURCES, type Adapter, type Expected, type SourceClass,
  type SupervisorConfig, type SupervisorRequest, type TaskRecord, type VaultLocks,
} from "../src/index.ts";

export { facts, NET, OTHER_POOL, POOL, VAULT };
export type Fixtures = ReturnType<typeof facts>;

export const RATE_P = `rates.${POOL.slice(0, 4)}`;
export const RATE_Q = `rates.${OTHER_POOL.slice(0, 4)}`;

export const EXPECTED: readonly Expected[] = [
  ...REQUIRED_SOURCES,
  { id: RATE_P, capability: "read:market", required: false, pool: POOL },
  { id: RATE_Q, capability: "read:market", required: false, pool: OTHER_POOL },
  { id: "chat", capability: "read:chat", required: false },
  { id: "research", capability: "read:research", required: false },
];

export function fixtureAdapter(id: string, data: () => unknown, sourceClass: SourceClass = "CHAIN", over: Partial<Adapter> = {}): Adapter {
  return {
    id, sourceClass, origin: "FIXTURE", costUnits: 1,
    health: async () => ({ pluginId: id, status: "ENABLED", reasons: [], ledger: 500 }),
    read: async () => data(),
    ...over,
  };
}

export function adapters(f: Fixtures = facts(), text: { chat?: unknown; research?: unknown } = {}): Adapter[] {
  return [
    fixtureAdapter("mandate", () => f.mandate),
    fixtureAdapter("vault", () => f.vault),
    fixtureAdapter("lease", () => f.lease),
    fixtureAdapter("market-snapshot", () => f.market.snapshot),
    fixtureAdapter(RATE_P, () => f.market.rates[0]!.quote, "PROVIDER"),
    fixtureAdapter(RATE_Q, () => f.market.rates[1]!.quote, "PROVIDER"),
    fixtureAdapter("chat", () => text.chat ?? f.messages, "MEMBER_CHAT"),
    fixtureAdapter("research", () => text.research ?? { report: "Fixture research note." }, "PAID_RESEARCH"),
  ];
}

/** In-memory stand-in for unit tests. The real lock is tested against Postgres in tests/integration/supervisor. */
export function memoryLocks(): VaultLocks & { claims: string[] } {
  const claims: string[] = [];
  return {
    claims,
    generation: async () => 0n,
    claim: async (c) => { claims.push(c.taskId); },
    begin: async () => {},
    settle: async () => {},
    abandon: async (id) => { claims.splice(claims.indexOf(id), 1); },
  };
}

export function harness(list: readonly Adapter[] = adapters(), over: Partial<SupervisorConfig> = {}) {
  const locks = memoryLocks();
  let records: readonly TaskRecord[] = [];
  const service = createSupervisorService({
    adapters: () => adapterSet(EXPECTED, list, "TEST_FIXTURE"),
    locks,
    lineage: { save: async (r) => { records = r; } },
    ...over,
  });
  return { service, locks, records: () => records };
}

export const request = (over: Partial<SupervisorRequest> = {}): SupervisorRequest => ({
  taskId: "task-1", trigger: "SCHEDULE", networkId: NET, vault: VAULT, holdingSecs: "2592000", planTtlSecs: "300",
  now: { time: "1000", ledger: 500 }, ...over,
});

/** Records what a planner was shown. The inner planner is the rules planner: no model runs. */
export function spyPlanner(): PlannerModel & { seen: string[] } {
  const seen: string[] = [];
  return {
    ...rulesPlanner, seen,
    next(req, signal) {
      seen.push(JSON.stringify(req));
      return rulesPlanner.next(req, signal);
    },
  };
}
