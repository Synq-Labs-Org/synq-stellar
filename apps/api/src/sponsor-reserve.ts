/**
 * What keeps the sponsor able to pay for exits and safety calls: a floor on its balance that nothing else may spend into,
 * and log lines about what is left. The lines carry pool names and amounts, never who called.
 */
import { Asset } from "@stellar/stellar-sdk";
import { readBalances, type ChainClient, type ExecutionStore } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { readUsage, type Pool } from "@sync-stellar/ledger";
import type { DEFAULT_LIMITS } from "./compose.ts";

/** A pool is called low from this share of its daily operations or fees, so that there is time to act. */
const LOW_AT_PERCENT = 50n;
const BALANCE_EVERY_MS = 60_000;

export async function nativeBalance(client: ChainClient, holder: string): Promise<bigint> {
  const [found] = await readBalances(client, [{ token: Asset.native().contractId(client.network.passphrase), holder }]);
  return found!.atoms;
}

/** How long a balance read may take: it is made while others wait for the sponsor's sequence number. */
const READ_WITHIN_MS = 3_000;
/** How long a failed or too low answer is taken as still true. A good one is never kept. */
const REFUSING_FOR_MS = 5_000;
const BEFORE_SEND = ["PROPOSED", "VALIDATED", "RESERVED", "SIMULATED"];

type Floor = { source: string; minimumStroops: bigint; balance: () => Promise<bigint> };

/**
 * The same store, but a reservation through it is refused if the account would be left below the floor once it and every
 * other open reservation were charged. The balance is read for each one, while the caller holds the sponsor's sequence
 * lane, so no send of this account can be between that read and the ledger.
 */
export function keepingReserve(store: ExecutionStore, floor: Floor): ExecutionStore {
  return createReserve(floor).keeping(store);
}

/**
 * One account's floor. `keeping` refuses at it, and refuses before the sequence lane is taken when the balance already
 * reads as too low or does not read. `keepingPrimary` holds only a reservation's own scopes to it and lets its overflow
 * through, for a call that must go out near the floor once the ordinary pool may not pay. A refusing answer is
 * remembered for a few seconds; it can only ever refuse, so a remembered one never lets the floor be passed.
 */
export function createReserve(floor: Floor) {
  let refused: { balance: bigint | null; until: number } | null = null;
  let asking: Promise<bigint | null> | null = null;

  const remembered = () => (refused && Date.now() < refused.until ? refused : null);

  async function fresh(): Promise<bigint | null> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((resolve) => { timer = setTimeout(resolve, READ_WITHIN_MS, null); });
    const balance = await Promise.race([floor.balance(), late]).catch(() => null).finally(() => clearTimeout(timer));
    if (balance === null || balance <= floor.minimumStroops) refused = { balance, until: Date.now() + REFUSING_FOR_MS };
    return balance;
  }

  /** Throws if nothing could be reserved now. Outside the lane, so requests arriving together share one read. */
  async function admit(): Promise<void> {
    const before = remembered();
    const balance = before ? before.balance : await (asking ??= fresh().finally(() => { asking = null; }));
    if (balance === null) throw new Refusal("SPONSOR_BALANCE_UNKNOWN");
    if (balance <= floor.minimumStroops) throw new Refusal("SPONSOR_BALANCE_LOW");
  }

  function held(store: ExecutionStore, primaryOnly: boolean): ExecutionStore {
    return {
      ...store,
      async transition(id, fromVersion, to, patch) {
        if (!patch?.reservation) return store.transition(id, fromVersion, to, patch);
        const before = remembered();
        // Read again for each one, under the lane: between an earlier read and here a send may have been included.
        const balanceStroops = before ? before.balance : await fresh();
        if (balanceStroops === null && !primaryOnly) throw new Refusal("SPONSOR_BALANCE_UNKNOWN");
        const reservation = { ...patch.reservation, floor: { source: floor.source, balanceStroops, minimumStroops: floor.minimumStroops, primaryOnly } };
        return store.transition(id, fromVersion, to, { ...patch, reservation });
      },
    };
  }

  return {
    keeping(store: ExecutionStore): ExecutionStore {
      if (floor.minimumStroops === 0n) return store;
      return {
        ...held(store, false),
        // Every send opens its row before it asks for the lane. A row that may already be on its way is left to be looked up.
        async open(input) {
          const row = await store.open(input);
          if (BEFORE_SEND.includes(row.state)) await admit();
          return row;
        },
      };
    },
    keepingPrimary: (store: ExecutionStore): ExecutionStore => (floor.minimumStroops === 0n ? store : held(store, true)),
  };
}

export type FeeLevel = "OK" | "LOW" | "STOPPED" | "UNKNOWN" | "NOT_CONFIGURED";
/** Worst first: an account that cannot be read says less than one known to be low. */
const WORST: FeeLevel[] = ["STOPPED", "LOW", "UNKNOWN", "OK"];
const watched = new WeakMap<Pool, () => Promise<FeeLevel>>();

/** What the reporter of this database's sponsor last read, for health. */
export const feeAccountLevel = (pool: Pool): Promise<FeeLevel> => watched.get(pool)?.() ?? Promise.resolve("NOT_CONFIGURED");

// LOW from twice the floor, so that there is time to top up before ordinary sponsorship stops.
const mainLevel = (balance: bigint, floor: bigint) => (balance < floor ? "STOPPED" : balance < floor * 2n ? "LOW" : "OK");

/**
 * Reads the accounts on a timer, so that a low one shows before a member meets it. The first read is made when first
 * asked for, and a reading two rounds old is made again rather than repeated.
 */
function watchAccounts(client: ChainClient, main: string, exit: string | undefined, floor: bigint): () => Promise<FeeLevel> {
  let reading: { level: FeeLevel; at: number } | null = null;
  let asking: Promise<FeeLevel> | null = null;
  async function level(holder: string, of: (balance: bigint) => FeeLevel): Promise<FeeLevel> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => { timer = setTimeout(reject, READ_WITHIN_MS, new Error("late")); });
    return Promise.race([nativeBalance(client, holder), late]).then(of, () => "UNKNOWN" as const).finally(() => clearTimeout(timer));
  }
  const read = () => (asking ??= Promise.all([
    level(main, (balance) => mainLevel(balance, floor)),
    ...(exit ? [level(exit, (balance) => (balance < floor ? "LOW" : "OK"))] : []),
  ]).then((levels) => {
    const worst = WORST.find((each) => levels.includes(each))!;
    reading = { level: worst, at: Date.now() };
    return worst;
  }).finally(() => { asking = null; }));
  setInterval(() => void read(), BALANCE_EVERY_MS).unref();
  return () => (reading && Date.now() - reading.at < 2 * BALANCE_EVERY_MS ? Promise.resolve(reading.level) : read());
}

export function reserveReporter(deps: {
  pool: Pool; client: ChainClient; sponsorAddress: string; exitSponsorAddress?: string; limits: typeof DEFAULT_LIMITS; log: (line: string) => void;
}) {
  const { limits, log } = deps;
  const pools = {
    safety: limits.safety.global, "safety-shared": limits.safetyShared.global,
    exit: limits.exit.global, "exit-shared": limits.exitShared.global,
  };
  const floor = limits.reserveFloorStroops;
  let balanceAt = 0;
  watched.set(deps.pool, watchAccounts(deps.client, deps.sponsorAddress, deps.exitSponsorAddress, floor));

  async function poolLine(name: keyof typeof pools) {
    const quota = pools[name];
    const used = await readUsage(deps.pool, "GLOBAL", name);
    const percent = (part: bigint, whole: bigint) => (whole === 0n ? 100n : (part * 100n) / whole);
    const byCount = percent(BigInt(used.operations), BigInt(quota.maxOperations));
    const byFee = percent(used.feeStroops, quota.maxStroops);
    const share = byCount > byFee ? byCount : byFee;
    const level = share >= 100n ? "EXHAUSTED" : share >= LOW_AT_PERCENT ? "LOW" : "OK";
    log(`sponsor-reserve pool=${name} operations=${used.operations}/${quota.maxOperations} stroops=${used.feeStroops}/${quota.maxStroops} level=${level}`);
  }

  async function balanceLine() {
    if (Date.now() - balanceAt < BALANCE_EVERY_MS) return;
    balanceAt = Date.now();
    try {
      const balance = await nativeBalance(deps.client, deps.sponsorAddress);
      const found = mainLevel(balance, floor);
      const level = found === "STOPPED" ? "ORDINARY_STOPPED" : found;
      log(`sponsor-reserve account=xlm stroops=${balance} floor=${floor} level=${level}`);
    } catch {
      log(`sponsor-reserve account=xlm floor=${floor} level=UNKNOWN`);
    }
    // The exits' own account has no floor under it: nothing else spends from it.
    if (!deps.exitSponsorAddress) return;
    try {
      const balance = await nativeBalance(deps.client, deps.exitSponsorAddress);
      log(`sponsor-reserve account=exit-xlm stroops=${balance} level=${balance < floor ? "LOW" : "OK"}`);
    } catch {
      log("sponsor-reserve account=exit-xlm level=UNKNOWN");
    }
  }

  /** `name` is the pool the call that just ended drew on, if a protected one. Never throws. */
  return async function report(name?: string): Promise<void> {
    try {
      if (name === "safety") for (const each of ["safety", "safety-shared"] as const) await poolLine(each);
      if (name === "exit") for (const each of ["exit", "exit-shared"] as const) await poolLine(each);
      await balanceLine();
    } catch {
      log("sponsor-reserve level=UNKNOWN");
    }
  };
}
