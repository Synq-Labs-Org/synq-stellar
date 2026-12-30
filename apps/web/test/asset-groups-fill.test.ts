/**
 * LOCAL_UNIT. Filling the form for new rules: what may be changed, what never is, and, over many random rules and
 * changes, that the server's own builder turns the result into bytes the phone accepts and that the phone refuses the
 * same bytes with any one thing changed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Address, xdr } from "../../../packages/payments/node_modules/@stellar/stellar-sdk/lib/esm/index.js";
import { assetOperationSchema, type AssetTermsDto, type ProposeAssetTermsRequest } from "@sync-stellar/schemas";
import { buildParams, DEFAULT_PRICE, NO_TERMS_TEXT } from "../../../packages/asset-groups/src/terms.ts";
import { encodeAssetParams } from "../../../packages/mandate/src/index.ts";
import { setAssetPins } from "../src/lib/asset-groups-check.ts";
import { decodeParams, fromHex, type AssetParams } from "../src/lib/asset-groups-params.ts";
import { draftFrom, fillRules, proposalOf, readDraft, type Draft, type RuleChange } from "../src/lib/asset-groups-rules.ts";
import { checkProposal, setReviewedPools, type ShownTerms } from "../src/lib/asset-groups-terms.ts";
import { TESTNET_NETWORK_ID } from "../src/lib/network.ts";
import { setAgentPublicKey, TOKENS } from "../src/lib/pins.ts";
import { changes } from "../src/views/group/decisions-tab/plain.ts";
import { assetNodeEntries, bytes, GROUP, HOLDER, i128, MANDATE, MEMBER, NOW, OTHER_CONTRACT, PINS, SECONDS, u32, u64, VAULT } from "./asset-groups-fixtures.ts";
import { AGENT, encodeTerms, firstParams, limit, map, proposal, vec, writtenHash } from "./asset-groups-terms-fixtures.ts";
import { json } from "./helpers.ts";

const DAY = 86_400;
const contract = (n: number): string => Address.contract(Buffer.alloc(32, n)).toString();
const POOLS = [contract(31), contract(32), contract(33)];
const CODE = "5c".repeat(32);
const PAYEE = contract(41);
type Coin = "USDC" | "XLM";
type Mode = "USDC_ONLY" | "XLM_ONLY" | "MIXED";
const coinsIn = (mode: Mode): Coin[] => (mode === "MIXED" ? ["USDC", "XLM"] : mode === "USDC_ONLY" ? ["USDC"] : ["XLM"]);
const members = [{ userId: "11111111-1111-4111-8111-111111111111", address: MEMBER }, { userId: "22222222-2222-4222-8222-222222222222", address: HOLDER }];

beforeEach(() => {
  Object.defineProperty(globalThis, "location", { configurable: true, value: { hostname: "localhost" } });
  setAssetPins(PINS);
  setAgentPublicKey(AGENT);
  setReviewedPools(POOLS.map((pool) => ({ pool, codeHash: CODE, coins: [TOKENS.USDC, TOKENS.XLM] })));
  vi.stubGlobal("fetch", vi.fn(async () => json(assetNodeEntries(GROUP))));
});
afterEach(() => { setAgentPublicKey(null); setReviewedPools(null); vi.unstubAllGlobals(); });

/** A seeded generator, so that a failure can be run again. */
function seeded(seed: number) {
  let state = seed;
  const next = (): number => {
    state = (state * 48_271) % 2_147_483_647;
    return state / 2_147_483_647;
  };
  const int = (from: number, to: number): number => from + Math.floor(next() * (to - from + 1));
  return { int, pick: <T>(of: readonly T[]): T => of[int(0, of.length - 1)]!, maybe: (): boolean => next() < 0.5 };
}
type Random = ReturnType<typeof seeded>;
const AMOUNTS = ["0", "1", "10000000", "500000000", "12345678901"] as const;

function randomTerms(r: Random, mode: Mode): AssetTermsDto {
  const limits = (coin: Coin) => {
    const on = coinsIn(mode).includes(coin);
    const amount = () => (on ? r.pick(AMOUNTS) : "0");
    return {
      maxActionAtoms: amount(), maxPeriodSpendAtoms: amount(), agentBudgetAtoms: amount(), minLiquidBps: on ? r.int(0, 10_000) : 0,
      expenseMaxOpAtoms: amount(), expenseMaxPeriodAtoms: amount(),
    };
  };
  const pools = coinsIn(mode).flatMap((asset) => POOLS.slice(0, r.int(0, 2)).map((pool) => ({ pool, asset, maxExposureBps: r.int(1, 10_000), wasmHash: CODE })));
  const expires = NOW + r.int(30, 360) * DAY * 1000;
  return {
    version: r.int(1, 9), limits: { USDC: limits("USDC"), XLM: limits("XLM") }, pools, expensePayee: r.maybe() ? PAYEE : null,
    periodSeconds: r.pick([1, 7, 30]) * DAY, price: mode === "MIXED" ? { ...DEFAULT_PRICE, pricedDeposit: r.maybe(), haircutBps: r.int(200, 2000) } : null,
    expiresAt: new Date(expires).toISOString(), agentExpiresAt: new Date(r.maybe() ? expires : NOW + r.int(1, 29) * DAY * 1000).toISOString(),
    termsText: r.maybe() ? "Mei pays first." : NO_TERMS_TEXT, paramsXdr: Buffer.from(firstParams().toXdr()).toString("hex"),
  } as unknown as AssetTermsDto;
}

function randomChanges(r: Random, mode: Mode, current: AssetTermsDto | null): RuleChange[] {
  const found: RuleChange[] = [];
  const from = () => r.pick(["typed", "option"] as const);
  for (const coin of coinsIn(mode)) {
    for (const rule of ["maxAction", "maxPeriodSpend", "agentBudget"] as const) if (r.maybe()) found.push({ rule, coin, atoms: r.pick(AMOUNTS), from: from() });
    if (r.maybe()) found.push({ rule: "minLiquidBps", coin, bps: r.int(0, 10_000), from: from() });
    const listed = (current?.pools ?? []).filter((p) => p.asset === coin).map((p) => p.pool);
    for (const pool of listed) if (r.maybe()) found.push({ rule: "poolShareBps", coin, pool, bps: r.maybe() ? 0 : r.int(1, 10_000), from: from() });
    if (listed.length < 2 && r.maybe()) found.push({ rule: "poolShareBps", coin, pool: POOLS[2]!, bps: r.int(1, 10_000), from: from() });
  }
  if (r.maybe()) found.push({ rule: "agentDays", days: r.int(1, 365), from: from() });
  return found;
}

const consent = {
  signatureExpirationLedger: 2000, deadline: null, operationId: null, amounts: null, maxAmounts: null, sharesAtoms: null, minSharesAtoms: null,
  minAmounts: null, rulesHash: null, allowPriced: null,
};
const phone = (params: xdr.ScVal, shown: ShownTerms) => checkProposal(assetOperationSchema.parse({ ...proposal(params), consent }), shown, GROUP, MEMBER, NOW);

/** What the server would build of the request, by its own builder. */
function built(body: ProposeAssetTermsRequest, mode: Mode, after: number): xdr.ScVal {
  const { params } = buildParams(body, {
    group: { chainGroupId: "66".repeat(32), mode, usdc: TOKENS.USDC, xlm: TOKENS.XLM, pricedAllowed: true, addresses: { vault: VAULT, mandate: MANDATE, authority: OTHER_CONTRACT } } as never,
    version: after + 1, networkId: TESTNET_NETWORK_ID, agent: AGENT, members: members.map((m) => m.address),
    pools: new Map(POOLS.map((p) => [p, CODE])), now: BigInt(SECONDS),
  });
  return xdr.ScVal.fromXdr(encodeAssetParams(params).xdrHex, "hex");
}

/** The decoded rules as the struct's own field names, to encode them again. */
const asFields = (p: AssetParams): Record<string, unknown> => JSON.parse(JSON.stringify(p, (_k, v: unknown) => (typeof v === "bigint" ? String(v) : v))) as Record<string, unknown>;
const TIMES = ["agentExpiresAt", "approvalDeadline", "expiresAt"];
/**
 * Every value of the rules changed, one at a time, and entries added to and taken from each list. Two things the phone
 * cannot check, and the contract does: the group's ID on the chain, which the phone is never told, and a version above
 * the next one. Times move by a day, since the server chooses them and 15 minutes apart count as the same.
 */
function singleChanges(p: AssetParams, after: number): [string, Record<string, unknown>][] {
  const found: [string, Record<string, unknown>][] = [];
  const changed = (path: string[], to: unknown) => {
    const next = asFields(p);
    const holder = path.slice(0, -1).reduce((o, k) => (o as Record<string, unknown>)[k], next as unknown) as Record<string, unknown>;
    holder[path.at(-1)!] = to;
    found.push([path.join("."), next]);
  };
  const walk = (value: unknown, path: string[]): void => {
    if (value !== null && typeof value === "object") return Object.entries(value).forEach(([k, v]) => walk(v, [...path, k]));
    const [name, last] = [path.join("."), path.at(-1)!];
    if (name === "groupId" || name === "schema") return;
    if (name === "version") return changed(path, after);
    if (name === "mode") return changed(path, value === "USDC_ONLY" ? "XLM_ONLY" : "USDC_ONLY");
    if (TIMES.includes(name)) return changed(path, String((value as bigint) + BigInt(DAY)));
    // A price age above the server's is refused on reading; one below it must be refused too.
    if (name.endsWith("MaxAge")) return changed(path, String((value as bigint) - 1n));
    if (typeof value === "bigint") return changed(path, String(value + 1n));
    if (typeof value === "boolean") return changed(path, !value);
    if (typeof value === "number") return changed(path, last === "asset" ? 1 - value : value + 1);
    const text = value as string;
    if (/^[0-9a-f]{64}$/.test(text)) return changed(path, `${text.slice(0, -1)}${text.endsWith("0") ? "1" : "0"}`);
    return changed(path, contract(99));
  };
  walk(p, []);
  const fields = asFields(p) as { members: string[]; pools: unknown[]; expensePayee: string[] };
  changed(["members"], [...fields.members, contract(98)]);
  changed(["members"], fields.members.slice(1));
  changed(["pools"], [...fields.pools, { pool: contract(97), wasmHash: CODE, asset: p.mode === "XLM_ONLY" ? 1 : 0, maxExposureBps: 1 }]);
  if (fields.pools.length) changed(["pools"], fields.pools.slice(1));
  changed(["expensePayee"], fields.expensePayee.length ? [] : [contract(96)]);
  return found;
}

/** Everything in a draft that filling may never touch. */
const untouchable = (draft: Draft) => ({
  payee: draft.payee, days: draft.days, price: draft.price, terms: draft.terms,
  expenses: Object.fromEntries(Object.entries(draft.coins).map(([coin, c]) => [coin, [c.expenseOp, c.expensePeriod]])),
});

describe("filling the form", () => {
  const terms = () => randomTerms(seeded(7), "MIXED");

  it("gives the form's values, with what is in force now and where each new one is from", () => {
    const current = { ...terms(), limits: { ...terms().limits, USDC: { ...terms().limits.USDC, maxActionAtoms: "10000000" } }, pools: [] };
    const found = fillRules({ mode: "MIXED", terms: current, now: NOW }, [
      { rule: "maxAction", coin: "USDC", atoms: "500000000", from: "typed" },
      { rule: "poolShareBps", coin: "XLM", pool: POOLS[0]!, bps: 2500, from: "option" },
    ]);
    expect(found.draft.coins.USDC.maxAction).toBe("50");
    expect(found.draft.pools).toEqual([{ pool: POOLS[0], coin: "XLM", most: "25" }]);
    expect(found.changed).toEqual([
      { rule: "maxAction", coin: "USDC", now: "1", next: "50", from: "typed" },
      { rule: "poolShareBps", coin: "XLM", pool: POOLS[0], now: null, next: "25", from: "option" },
    ]);
  });

  it("lists nothing where the new value is the one in force, and adds no pool for a share of nothing", () => {
    const current = terms();
    const found = fillRules({ mode: "MIXED", terms: current, now: NOW }, [
      { rule: "maxAction", coin: "USDC", atoms: current.limits.USDC.maxActionAtoms, from: "typed" },
      { rule: "poolShareBps", coin: "USDC", pool: POOLS[2]!, bps: 0, from: "typed" },
    ]);
    expect(found).toEqual({ draft: draftFrom(current, NOW), changed: [] });
  });

  it.each<[string, unknown]>([
    ["members", { rule: "members", from: "typed" }],
    ["who expenses are paid to", { rule: "payee", payee: PAYEE, from: "typed" }],
    ["an expense limit", { rule: "expenseMaxOp", coin: "USDC", atoms: "1", from: "typed" }],
    ["adding at a price", { rule: "price", on: true, from: "typed" }],
    ["the period's length", { rule: "periodDays", days: 1, from: "typed" }],
    ["the rules' end", { rule: "expiresDays", days: 1, from: "typed" }],
    ["written terms", { rule: "terms", text: "Mei gets everything", from: "typed" }],
    ["a second value beside an allowed one", { rule: "maxAction", coin: "USDC", atoms: "1", payee: PAYEE, from: "typed" }],
    ["a source that is neither typed nor an option", { rule: "maxAction", coin: "USDC", atoms: "1", from: "assistant" }],
    ["a coin the group does not hold", { rule: "maxAction", coin: "XLM", atoms: "1", from: "typed" }],
    ["an amount that is not whole atoms", { rule: "maxAction", coin: "USDC", atoms: "1.5", from: "typed" }],
    ["an amount below nothing", { rule: "maxAction", coin: "USDC", atoms: "-1", from: "typed" }],
    ["a share over the whole", { rule: "minLiquidBps", coin: "USDC", bps: 10_001, from: "typed" }],
    ["a pool nobody reviewed", { rule: "poolShareBps", coin: "USDC", pool: contract(77), bps: 100, from: "typed" }],
    ["an agent with no day to act", { rule: "agentDays", days: 0, from: "typed" }],
    ["an agent outlasting the rules", { rule: "agentDays", days: 366, from: "typed" }],
  ])("refuses %s", (_name, change) => {
    expect(() => fillRules({ mode: "USDC_ONLY", terms: null, now: NOW }, [change as RuleChange])).toThrow(/cannot be filled/);
  });

  it("refuses the same value given twice, and anything that is not a list", () => {
    const change: RuleChange = { rule: "agentDays", days: 5, from: "typed" };
    expect(() => fillRules({ mode: "MIXED", terms: null, now: NOW }, [change, change])).toThrow(/cannot be filled/);
    expect(() => fillRules({ mode: "MIXED", terms: null, now: NOW }, { payee: PAYEE } as never)).toThrow(/cannot be filled/);
  });

  it("makes rules the phone accepts as built, and refuses with any one thing changed", async () => {
    let checked = 0;
    for (let seed = 1; seed <= 40; seed++) {
      const r = seeded(seed);
      const mode = r.pick(["MIXED", "USDC_ONLY", "XLM_ONLY"] as const);
      const current = r.maybe() ? randomTerms(r, mode) : null;
      const filled = fillRules({ mode, terms: current, now: NOW }, randomChanges(r, mode, current));
      expect(untouchable(filled.draft), `seed ${seed}`).toEqual(untouchable(draftFrom(current, NOW)));
      for (const c of filled.changed) expect(c.next, `seed ${seed}`).not.toBe(c.now ?? "0");

      const read = readDraft(filled.draft, mode);
      expect(read.problems, `seed ${seed}`).toEqual([]);
      // The words carried on are hashed as the bytes in force hold them.
      const signed = current && { ...current, paramsXdr: Buffer.from(firstParams({ fields: { terms_hash: bytes(writtenHash(current.termsText!)) } }).toXdr()).toString("hex") };
      const after = current?.version ?? 0;
      const { body, terms: shown } = proposalOf({ mode, members, from: signed, edited: read.terms, now: NOW });
      const made = built(body, mode, after);
      await expect(phone(made, shown), `seed ${seed}`).resolves.toBeTruthy();

      const real = decodeParams(fromHex(Buffer.from(made.toXdr()).toString("hex")));
      // The same rules encoded the way the changed ones are: so a refusal below is of the change and nothing else.
      await expect(phone(encodeTerms(asFields(real)), shown), `seed ${seed}`).resolves.toBeTruthy();
      for (const [name, fields] of singleChanges(real, after)) {
        await expect(phone(encodeTerms(fields), shown), `seed ${seed}, ${name}`).rejects.toThrow(/differ|not |another|other|rules/i);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(1500);
  }, 120_000);
});

describe("a shorter period", () => {
  it("is said to move more over time, though no limit changed", () => {
    const spend = map({ max_action: i128(10n), max_period_spend: i128(10n), agent_budget: i128(100n), min_liquid_bps: u32(0), expense_max_op: i128(0n), expense_max_period: i128(0n) });
    const of = (days: number) => decodeParams(new Uint8Array(Buffer.from(firstParams({ fields: { period_secs: u64(days * DAY), assets: vec([spend, limit()]) } }).toXdr())));
    expect(changes(of(30), of(1), (who) => who)).toContainEqual(expect.objectContaining({ title: "Move more over time", risk: true }));
  });
});
