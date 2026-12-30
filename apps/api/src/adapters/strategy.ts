/**
 * What the group's vault holds in lending pools and venues, what it owes, and the agent move that is still open. Every
 * figure is the contracts' own: the vault's positions and valuation, and each venue's `value`. A figure that cannot be
 * read, or parts that do not add up to the vault's figure, are "not known", never a partial sum. No yield or stress
 * figure is computed here. The move is the stored run whose queued ticket has no final answer.
 */
import { Address, scValToNative, xdr } from "@stellar/stellar-sdk";
import { readBalances, readContract, readContractIdentity, type ChainClient, type DataClass } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { addressVal, ledgerEntries, verifiedContracts, type Pool, type WasmPins } from "@sync-stellar/ledger";
import { readVenueHolding } from "@sync-stellar/redemption";
import type { Proposal, Strategies } from "@sync-stellar/schemas";
import type { Trace } from "@sync-stellar/supervisor";
import { readValuation, type Valuation } from "../chain-reads.ts";
import type { MarketReader } from "../market.ts";
import type { StrategyPort } from "../ports.ts";
import { retried } from "../reads.ts";
import { marketPort } from "./market.ts";

const UUID = /^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const CLASSES: readonly DataClass[] = ["LOCAL_UNIT", "LOCAL_UPSTREAM", "TESTNET_READ"];
/** The only kind of position the vault keeps in its `Pools` list. */
const LENDING = "Blend lending pool";

/** The released venue contracts (contracts/README.md). Any other code is not named. */
export const VENUE_CODE = {
  defindex: "5792d49ae48831a794ea6832be22ff8862785b798fb64bd892baa0f063b148b1",
  soroswap: "2b7e0c703f09d37ea4560891ac126298fc8c9de67fde3e4c409a2e2294474aa0",
  spectra: "0d8ad32f30a4d835804f8fcf51bcc7e4bf65130b9fc0e517f95f17290ba0ea90",
} as const;

/** What the testnet instances of each venue are: run or deployed by developers, all of them. */
const VENUES = {
  defindex: { name: "DeFindex vault", kind: "VARIABLE", exitNote: "Paid in USDC, as far as the DeFindex vault and its lending pool have cash." },
  soroswap: { name: "Token bought on Soroswap", kind: "SPOT", exitNote: "Sold for USDC, only at a price within the venue's limit of the oracle price." },
  spectra: { name: "Spectra principal token", kind: "FIXED", exitNote: "Before maturity, only as far as listed buy orders reach. After it, redeemed for USDC as far as there is cash." },
} as const;
const UNRECOGNISED = { name: "Unrecognised contract", kind: "UNKNOWN", exitNote: "This contract is not a released venue, so how it pays out is not known." } as const;

type Holding = Strategies["holdings"][number];
interface Lending { supply: bigint; collateral: bigint; debt: bigint; foreign_debt: boolean }

/** A part that cannot be read is null. Only a failed read is: anything else is passed on. */
const part = <T>(read: () => Promise<T>): Promise<T | null> => retried(read).catch((error: unknown) => {
  if (error instanceof Refusal && error.code === "READ_UNAVAILABLE") return null;
  throw error;
});
const total = (values: (bigint | null)[]): bigint | null =>
  values.some((v) => v === null) ? null : (values as bigint[]).reduce((a, v) => a + v, 0n);
/** Interest accrues from one ledger to the next, so parts read between two valuations lie between them. */
const within = (sum: bigint, a: bigint, b: bigint): boolean => (a <= sum && sum <= b) || (b <= sum && sum <= a);
const atoms = (v: bigint | null): string | null => (v === null ? null : v.toString());

export function strategyPort(deps: { pool: Pool; client: ChainClient; pins: WasmPins; market: MarketReader }): StrategyPort {
  const { pool, client, market } = deps;
  const rates = marketPort(deps);

  async function member(userId: string, groupId: string): Promise<void> {
    const found = UUID.test(groupId)
      && (await pool.query("SELECT 1 FROM memberships WHERE group_id = $1 AND user_id = $2 AND status = 'ACTIVE'", [groupId, userId])).rowCount;
    if (!found) throw new Refusal("GROUP_NOT_FOUND");
  }

  /** A value the vault has no view for. Undefined when it was never written. */
  async function stored(vault: string, name: string): Promise<unknown> {
    const key = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
      contract: Address.fromString(vault).toScAddress(), key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(name)]),
      durability: xdr.ContractDataDurability.persistent,
    }));
    const entry = (await ledgerEntries(client, key)).entries[0]?.val;
    return entry?.type === "contractData" ? scValToNative(entry.contractData.val) : undefined;
  }
  const storedList = (vault: string, name: string) => retried(async () => ((await stored(vault, name)) ?? []) as string[]);
  const call = async <T>(contract: string, fn: string, args: xdr.ScVal[] = []): Promise<T> => (await readContract(client, contract, fn, args)).value as T;

  /** Null when the vault refuses to value itself. A node that does not answer refuses the whole read. */
  const valuation = (vault: string): Promise<Valuation | null> => retried(() => readValuation(client, vault)).catch((error: unknown) => {
    if (error instanceof Refusal && (error.detail.cause === "READ_FAILED" || error.detail.cause === "RESTORE_REQUIRED")) return null;
    throw error;
  });

  /** Null when there is no code to compare, so the contract is not named. */
  const codeOf = (at: string): Promise<string | null> => part(async () => (await readContractIdentity(client, at)).wasmHash).catch((error: unknown) => {
    if (error instanceof Refusal && (error.code === "CONTRACT_NOT_FOUND" || error.code === "UNSUPPORTED_EXECUTABLE")) return null;
    throw error;
  });

  async function lending(vault: string, asset: string, at: string) {
    const position = await part(() => call<Lending>(vault, "position", [addressVal(at)]));
    const held = position && position.supply + position.collateral;
    // The pool's cash only bounds the exit estimate.
    const cash = held ? await part(async () => (await readBalances(client, [{ token: asset, holder: at }]))[0]!.atoms) : null;
    const holding: Holding | null = held === 0n ? null : {
      id: at, name: LENDING, contract: at, kind: "VARIABLE", valueAtoms: atoms(held),
      rateBps: null, maturity: null, fees: null, exitNowAtoms: held === null || cash === null ? null : (cash < held ? cash : held).toString(),
      exitNote: "Paid in USDC, as far as the pool has cash to pay out.", receipt: null, developerLiquidity: market.developerDeployed.includes(at),
    };
    return { at, position, held, holding };
  }

  async function venue(vault: string, at: string) {
    const [{ position, backed, value: held, exitNow }, code] = await Promise.all([readVenueHolding(client, vault, at, part), codeOf(at)]);
    const kind = (Object.keys(VENUE_CODE) as (keyof typeof VENUE_CODE)[]).find((k) => VENUE_CODE[k] === code);
    const about = kind ? VENUES[kind] : UNRECOGNISED;
    if (backed === 0n) return { held: 0n, holding: null };
    const symbol = position && await part(() => call<string>(position.receipt, "symbol"));
    const decimals = position && await part(() => call<number>(position.receipt, "decimals"));
    const maturity = kind === "spectra" ? await part(async () => Number((await call<{ maturity: bigint }>(at, "params")).maturity)) : null;
    const holding: Holding = {
      id: at, name: about.name, contract: at, kind: about.kind, valueAtoms: atoms(held), rateBps: null, maturity, fees: null,
      exitNowAtoms: atoms(exitNow), exitNote: about.exitNote,
      // An exit in kind hands over this token, so it is named even when the token itself does not answer.
      // The XLM token contract calls itself "native".
      receipt: position ? { symbol: symbol === "native" ? "XLM" : symbol ?? position.receipt, decimals: Number(decimals ?? 0) } : null,
      developerLiquidity: !!kind || market.developerDeployed.includes(at),
      ...(held === null ? { priceProblem: "The venue's value could not be read." } : {}),
    };
    return { held, holding };
  }

  async function read(vault: string, asset: string) {
    const before = await valuation(vault);
    const [pools, venues] = await Promise.all([storedList(vault, "Pools"), storedList(vault, "List")]);
    const lent = await Promise.all(pools.map((at) => lending(vault, asset, at)));
    const placed = await Promise.all(venues.map((at) => venue(vault, at)));
    const after = await valuation(vault);
    // A trade moves idle cash: parts read around one belong to neither figure.
    const steady = before && after && before.idle === after.idle ? after : null;
    const positions = total([...lent, ...placed].map((p) => p.held));
    const debt = total(lent.map((p) => (p.position && !p.position.foreign_debt ? p.position.debt : null)));
    const owedOk = !!steady && debt !== null && within(debt, before!.debt, steady.debt);
    const allOk = owedOk && positions !== null && within(positions, before!.positions, steady.positions);
    const idle = after?.idle ?? await part(async () => (await stored(vault, "Idle")) as bigint | undefined ?? null);
    return {
      blocked: !after,
      idle: before && after && before.idle !== after.idle ? null : idle,
      total: allOk ? steady.nav : null,
      debt: owedOk ? steady.debt : null,
      debts: lent.flatMap(({ at, position }) => (position && (position.debt > 0n || position.foreign_debt)
        ? [{ contract: at, amountAtoms: position.debt.toString(), otherAsset: position.foreign_debt }] : [])),
      holdings: [...lent, ...placed].flatMap((p) => (p.holding ? [p.holding] : [])),
    };
  }

  return {
    async strategies(userId, groupId): Promise<Strategies> {
      await member(userId, groupId);
      const { vault, asset } = await retried(() => verifiedContracts(pool, client, deps.pins, groupId));
      // A rate that cannot be read is shown as not known; it does not hide what is held.
      const quoted = await rates.snapshot(userId, groupId).then((m) => m.rates, (error: unknown) => {
        if (!(error instanceof Refusal)) throw error;
        return [];
      });
      let seen = await read(vault, asset);
      // The vault values itself but the parts did not match: something moved while they were read.
      if (seen.total === null && !seen.blocked) seen = await read(vault, asset);
      const holdings = seen.holdings.map((h) => {
        const rate = quoted.find((r) => r.pool === h.contract);
        // 1e18 is 100%, so 1e14 is one basis point. A rate under one keeps its fraction.
        return rate?.quality === "OK" && rate.type !== "FIXED_MATURITY" ? { ...h, rateBps: Number(rate.rateWad) / 1e14 } : h;
      });
      return {
        evidence: CLASSES[Math.min(CLASSES.indexOf(client.evidence), CLASSES.indexOf(market.evidence))]!,
        idleAtoms: atoms(seen.idle), totalAtoms: atoms(seen.total), debtAtoms: atoms(seen.debt), debts: seen.debts,
        withdrawalsBlocked: seen.blocked, holdings, shared: [],
        // What these depend on is not analysed, so all of it is reported as not known.
        unknownExposureAtoms: atoms(total(holdings.map((h) => (h.valueAtoms === null ? null : BigInt(h.valueAtoms))))),
      };
    },

    async proposal(userId, groupId): Promise<Proposal | null> {
      await member(userId, groupId);
      const { rows } = await pool.query<{ id: string; record: Trace; reasons: string[]; data_class: DataClass | null; created_at: Date; state: Proposal["state"] }>(
        `SELECT r.id, r.record, r.reasons, r.data_class, r.created_at, e.state FROM agent_runs r JOIN executions e ON e.id = r.execution_id
          WHERE r.group_id = $1 AND e.state NOT IN ('CONFIRMED','RECONCILED','REJECTED','FAILED') ORDER BY r.created_at DESC LIMIT 1`, [groupId]);
      const open = rows[0];
      const move = open?.record.outcome.move;
      if (!open || !move) return null;
      return {
        runId: open.id, createdAt: open.created_at.toISOString(), evidence: open.data_class, state: open.state, reasons: open.reasons,
        moves: [{
          action: move.action, pool: move.pool, strategy: `${move.action === "ENTER" || move.action === "EXIT" ? "Venue" : LENDING} ${move.pool}`,
          amountAtoms: move.amount, developerLiquidity: market.developerDeployed.includes(move.pool),
        }],
      };
    },
  };
}
