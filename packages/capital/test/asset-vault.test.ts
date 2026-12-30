import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  MIN_MINT, Refused, USDC, XLM, activate, agentSupply, agentWithdraw, approve, cancelRedeem, deposit, depositFrom,
  depositRatio, holdings, intentId, intentLive, lockedOf, lossBounds, pause, payExpense, payOutFormer, poolLeg, previewDeposit,
  processRedemption, propose, redeemInKind, registerIntent, releaseExcess, requestRedeem, revokeAgent, sharesOf, synced,
  unwindForExit, walletOf, type Asset, type DepositArgs, type Mode, type PoolRule, type World,
} from "../src/index.ts";
import { HASH, MEMBERS, NOW, UNIT, feeds, mixedTerms, pool, terms, world } from "./world.ts";

let op = 0;
const args = (member: string, asset: Asset, amount: bigint, over: Partial<DepositArgs> = {}): DepositArgs => ({
  payer: member, member, asset, amount, allowPriced: true, minShares: 1n, mandateHash: HASH, deadline: NOW + 10n ** 9n, opId: `op${++op}`, ...over,
});
const put = (w: World, m: string, a: Asset, n: bigint) => deposit(w, args(m, a, n)).world;
const code = (f: () => unknown) => {
  try { f(); } catch (e) { if (e instanceof Refused) return e.code; throw e; }
  return "OK";
};

describe("shares", () => {
  it("first deposit, late joiner and the last member out", () => {
    let w = put(world("USDC_ONLY"), "alice", USDC, 100n * UNIT);
    expect(sharesOf(w.vault, "alice")).toBe(100n * UNIT);
    w = put(w, "bob", USDC, 50n * UNIT);
    expect(sharesOf(w.vault, "bob")).toBe(50n * UNIT);
    w = redeemInKind(w, "alice", 100n * UNIT, [0n, 0n], [], "a").world;
    w = redeemInKind(w, "bob", 50n * UNIT, [0n, 0n], [], "b").world;
    expect([w.vault.totalShares, w.vault.balance[USDC], w.vault.free[USDC]]).toEqual([0n, 0n, 0n]);
  });

  it("a donation never changes what anyone's shares are worth", () => {
    let w = put(world("USDC_ONLY"), "alice", USDC, UNIT);
    w.vault.balance[USDC] += 1_000_000n * UNIT;
    w = put(w, "bob", USDC, UNIT);
    expect(sharesOf(w.vault, "bob")).toBe(UNIT);
  });

  it("refuses dust, a second use of an operation and a first deposit under the minimum", () => {
    expect(code(() => put(world("USDC_ONLY"), "alice", USDC, 9_999_999n))).toBe("BadAmount");
    const w = put(world("USDC_ONLY"), "alice", USDC, UNIT);
    expect(code(() => put(w, "bob", USDC, 9_999n))).toBe("MinShares");
    const a = args("bob", USDC, UNIT);
    expect(code(() => deposit(deposit(w, a).world, a))).toBe("OpUsed");
  });

  it("takes the money from the payer and gives the shares to the member", () => {
    const w0 = world("USDC_ONLY");
    const w = deposit(w0, args("alice", USDC, UNIT, { payer: "bob" })).world;
    expect(sharesOf(w.vault, "alice")).toBe(UNIT);
    expect(walletOf(w, "bob")[USDC]).toBe(walletOf(w0, "bob")[USDC] - UNIT);
    expect(walletOf(w, "alice")).toEqual(walletOf(w0, "alice"));
  });

  it("one-asset groups need no price and refuse the other asset", () => {
    for (const [mode, mine, other] of [["USDC_ONLY", USDC, XLM], ["XLM_ONLY", XLM, USDC]] as const) {
      let w = world(mode);
      w.feeds = { reflectorXlm: null, reflectorUsdc: null, chainlinkXlm: null, chainlinkUsdc: null };
      w = put(w, "alice", mine, 3n * UNIT);
      w = put(w, "bob", mine, UNIT);
      expect(code(() => put(w, "bob", other, UNIT))).toBe("BadAsset");
      expect(redeemInKind(w, "bob", UNIT, [0n, 0n], [], "x").out[mine]).toBe(UNIT);
    }
  });
});

const genesis = (w: World, usdc: bigint, xlm: bigint, m = "alice") =>
  depositRatio(w, { ...args(m, USDC, 0n), maxIn: [usdc, xlm] }).world;

describe("mixed groups", () => {
  it("gets both assets without a price only at the start; afterwards the second needs a priced deposit", () => {
    const w = genesis(world("MIXED", { allow: false }), 100n * UNIT, 400n * UNIT);
    expect([sharesOf(w.vault, "alice"), holdings(w.vault, USDC), holdings(w.vault, XLM)]).toEqual([100n * UNIT, 100n * UNIT, 400n * UNIT]);
    const one = put(world("MIXED", { allow: false }), "alice", USDC, 100n * UNIT);
    expect(code(() => put(one, "bob", XLM, 400n * UNIT))).toBe("PricedDisabled");
    // A ratio deposit into a one-asset group takes only that asset, so it cannot add the other.
    expect(depositRatio(one, { ...args("bob", USDC, 0n), maxIn: [10n * UNIT, 10n * UNIT] }).out.take).toEqual([10n * UNIT, 0n]);
    expect(code(() => genesis(world("MIXED"), 100n * UNIT, UNIT - 1n))).toBe("BadAmount");
    expect(code(() => genesis(world("USDC_ONLY"), 100n * UNIT, 100n * UNIT))).toBe("UseSingleDeposit");
  });

  it("an XLM contribution inside the 10% cap: the haircut falls on the one entering", () => {
    const w = put(put(world("MIXED"), "alice", USDC, 1_000n * UNIT), "bob", XLM, 400n * UNIT);
    // floor(400 * 0.245 / 1000 USDC held) of 1000 shares.
    expect(sharesOf(w.vault, "bob")).toBe(98n * UNIT);
    expect(code(() => put(put(world("MIXED"), "alice", USDC, 100n * UNIT), "bob", XLM, 400n * UNIT))).toBe("PricedCap");
  });

  it("never turns a price-free deposit into a priced one", () => {
    const w = put(world("MIXED"), "alice", USDC, 1_000n * UNIT);
    const dusted = put(w, "carol", XLM, 40n * UNIT);
    expect(code(() => deposit(dusted, args("bob", USDC, 50n * UNIT, { allowPriced: false })))).toBe("PricedNotAllowed");
    expect(code(() => put(w, "carol", XLM, 39n * UNIT))).toBe("PricedTooSmall");
  });

  it("refuses a missing, stale, future, non-positive or disagreeing source", () => {
    const w = put(world("MIXED"), "alice", USDC, 1_000n * UNIT);
    const at = (f: World["feeds"]) => code(() => put({ ...w, feeds: f }, "bob", XLM, 100n * UNIT));
    const good = feeds(2_500_000n);
    expect(at(good)).toBe("OK");
    expect(at({ ...good, chainlinkXlm: null })).toBe("PriceMissing");
    expect(at({ ...good, reflectorUsdc: null })).toBe("PriceMissing");
    expect(at(feeds(2_500_000n, 2_500_000n, NOW, 601n))).toBe("PriceStale");
    expect(at(feeds(2_500_000n, 2_500_000n, NOW, 60n, 14_401n))).toBe("PriceStale");
    expect(at(feeds(2_500_000n, 2_500_000n, NOW, -61n))).toBe("PriceInvalid");
    expect(at(feeds(0n))).toBe("PriceInvalid");
    expect(at(feeds(2_550_000n, 2_500_000n))).toBe("OK");
    expect(at(feeds(2_550_001n, 2_500_000n))).toBe("PriceDivergence");
  });

  it("refuses terms above the ceilings", () => {
    const cap = (bps: bigint) => ({ bps, amount: UNIT });
    const bad = (period: bigint, lifeBps: bigint) => code(() => world("MIXED", {
      terms: terms("MIXED", { mixed: mixedTerms({ caps: { op: cap(1n), member: cap(1n), period: cap(period), lifeBps } }) }),
    }));
    expect([bad(1_000n, 2_000n), bad(1_001n, 2_000n), bad(1_000n, 2_001n)]).toEqual(["OK", "BadParams", "BadParams"]);
    expect(code(() => world("MIXED", { terms: terms("MIXED", { periodSecs: 86_399n }) }))).toBe("BadParams");
    expect(code(() => world("MIXED", { terms: terms("MIXED", { expensePayee: "vault" }) }))).toBe("BadParams");
  });

  it("keeps the caps per day, per member and over the life of the vault", () => {
    let w = genesis(world("MIXED"), 1_000n * UNIT, 4_000n * UNIT);
    let day = 0n;
    const tryPut = (m: string, n: bigint) => {
      try { w = put(w, m, USDC, n); return "OK"; } catch (e) { return (e as Refused).code; }
    };
    expect([tryPut("bob", 20n * UNIT), tryPut("bob", 20n * UNIT), tryPut("bob", 20n * UNIT)]).toEqual(["OK", "OK", "PricedCap"]);
    let added = 2;
    for (; day < 6n; day++) {
      w = { ...w, now: NOW + day * 86_400n, feeds: feeds(2_500_000n, 2_500_000n, NOW + day * 86_400n) };
      for (const m of ["carol", "dave"]) if (tryPut(m, 90n * UNIT) === "OK") added++;
    }
    expect(w.vault.pricedLifePpm).toBeLessThanOrEqual(200_000n);
    expect(added).toBeLessThan(10);
    expect(lossBounds(w.vault.terms, NOW)).toEqual({ periodBps: 1_000n, lifeBps: 2_000n });
  });

  it("keeps priced deposits inside the weight bounds", () => {
    const t = terms("MIXED", { mixed: mixedTerms({ xlmMaxBps: 100n }) });
    const w = put(world("MIXED", { terms: t }), "alice", USDC, 1_000n * UNIT);
    expect(code(() => put(w, "bob", XLM, 200n * UNIT))).toBe("Weight");
  });
});

describe("exits", () => {
  const two = () => {
    let w = put(put(world("USDC_ONLY"), "alice", USDC, 1_800n * UNIT), "bob", USDC, 200n * UNIT);
    w = agentSupply(w, "p", USDC, 1_600n * UNIT).world;
    w.vault.pools[0]!.liquidity = 0n;
    return w;
  };

  it("pays wholly from cash when a pool cannot pay and cash covers the claim", () => {
    expect(redeemInKind(two(), "bob", 200n * UNIT, [0n, 0n], [], "a").out).toEqual([200n * UNIT, 0n]);
    expect(code(() => redeemInKind(two(), "alice", 1_800n * UNIT, [0n, 0n], [], "a"))).toBe("InsufficientLiquidity");
  });

  it("unwinds what the pool can give, holds it for the request and pays all of it", () => {
    let w = requestRedeem(two(), "alice", { id: "r", shares: 1_800n * UNIT, minOut: [0n, 0n], deadline: NOW + 100n }).world;
    w.vault.pools[0]!.liquidity = 1_000n * UNIT;
    w = unwindForExit(w, "alice", "r", "p", USDC).world;
    expect(w.vault.earmarked[USDC]).toBe(1_000n * UNIT);
    expect(code(() => processRedemption(w, "alice", "r"))).toBe("InsufficientLiquidity");
    // The held cash is not the agent's, and another member gets no part of it without asking for less.
    expect(code(() => agentSupply(w, "p", USDC, 401n * UNIT))).toBe("InsufficientLiquidity");
    w.vault.pools[0]!.liquidity = 1_000n * UNIT;
    w = unwindForExit(w, "alice", "r", "p", USDC).world;
    expect(processRedemption(w, "alice", "r").out).toEqual([1_800n * UNIT, 0n]);
    expect(cancelRedeem(w, "alice", "alice", "r").world.vault.earmarked[USDC]).toBe(0n);
  });

  it("leaves no pool dust that blocks the next first depositor", () => {
    let w = put(world("USDC_ONLY"), "alice", USDC, 100n * UNIT);
    w = agentSupply(w, "p", USDC, 2n).world;
    w.vault.pools[0]!.rate = 900_000_000_000n;
    w = redeemInKind(w, "alice", 100n * UNIT, [0n, 0n], [], "a").world;
    expect(code(() => put(w, "bob", USDC, UNIT))).toBe("OK");
  });
});

describe("expenses, pause and intents", () => {
  const funded = () => put(world("USDC_ONLY"), "alice", USDC, 1_000n * UNIT);

  it("pays an expense inside the ticket, or changes nothing at all", () => {
    const w = funded();
    const paid = payExpense(w, USDC, 5n * UNIT).world;
    expect([walletOf(paid, "payee")[USDC], holdings(paid.vault, USDC)]).toEqual([5n * UNIT, 995n * UNIT]);
    const stuck = structuredClone(w);
    stuck.blocked.add("payee");
    expect(code(() => payExpense(stuck, USDC, 5n * UNIT))).toBe("TransferFailed");
    // The refusal took neither budget nor window.
    expect([stuck.vault.agentSpent[USDC], stuck.vault.expenseWindow[USDC].used]).toEqual([0n, 0n]);
  });

  it("says which limit an expense broke", () => {
    const limit = { minLiquidBps: 1_000n, expenseMaxOp: 100n * UNIT, expenseMaxPeriod: 150n * UNIT, maxAction: 1_000n * UNIT, agentBudget: 5_000n * UNIT, maxPeriodSpend: 5_000n * UNIT };
    let w = put(world("USDC_ONLY", { terms: terms("USDC_ONLY", { asset: [limit, limit] }) }), "alice", USDC, 100n * UNIT);
    expect(code(() => payExpense(w, USDC, 1_001n * UNIT))).toBe("BadAmount");
    expect(code(() => payExpense(w, USDC, 101n * UNIT))).toBe("ExpenseCap");
    w = agentSupply(w, "p", USDC, 80n * UNIT).world;
    expect(code(() => payExpense(w, USDC, 21n * UNIT))).toBe("InsufficientLiquidity");
    expect(code(() => payExpense(w, USDC, 19n * UNIT))).toBe("LiquidReserve");
  });

  it("lets any active member pause, with or without shares, and nobody else", () => {
    // An empty group.
    expect(pause(world("USDC_ONLY"), "alice").world.vault.paused).toBe(true);
    // A member with no shares, in a group someone else has put money into.
    const w = put(world("USDC_ONLY"), "bob", USDC, UNIT);
    expect(revokeAgent(w, "alice").world.vault.agentRevoked).toBe(true);
    // A removed member who still holds shares.
    const gone = structuredClone(w);
    gone.vault.terms = { ...gone.vault.terms, members: ["alice", "carol", "dave"] };
    expect([code(() => pause(gone, "bob")), code(() => revokeAgent(gone, "bob"))]).toEqual(["NotMember", "NotMember"]);
  });

  it("serves the receiver's deposit, and says an intent is dead when it would fail", () => {
    let w = world("USDC_ONLY");
    w.wallets.set("rcv", [50n * UNIT, 0n]);
    const id = intentId("alice", "rcv", "n");
    const intent = { id, member: "alice", receiver: "rcv", maxAmount: 50n * UNIT, minShares: 40n * UNIT, mandateHash: HASH, expiresAt: NOW + 10n };
    expect(code(() => registerIntent(w, { ...intent, member: "bob" }, "n", 50n * UNIT))).toBe("IntentMismatch");
    w = registerIntent(w, intent, "n", 50n * UNIT).world;
    expect(intentLive(w, id)).toBe(true);
    const paid = depositFrom(w, "rcv", id, 50n * UNIT).world;
    expect([sharesOf(paid.vault, "alice"), intentLive(paid, id)]).toEqual([50n * UNIT, false]);
    const dear = put(w, "bob", USDC, 100n * UNIT);
    dear.vault.free[USDC] += 20n * UNIT;
    dear.vault.balance[USDC] += 20n * UNIT;
    expect(intentLive(dear, id)).toBe(true);
    dear.vault.free[USDC] += 20n * UNIT;
    dear.vault.balance[USDC] += 20n * UNIT;
    expect([intentLive(dear, id), code(() => depositFrom(dear, "rcv", id, 50n * UNIT))]).toEqual([false, "MinShares"]);
    expect(code(() => registerIntent(world("MIXED"), intent, "n", 50n * UNIT))).toBe("BadAsset");
  });

  it("holds the agent to the lease limits", () => {
    const limit = { minLiquidBps: 0n, expenseMaxOp: 100n * UNIT, expenseMaxPeriod: 100n * UNIT, maxAction: 10n * UNIT, agentBudget: 25n * UNIT, maxPeriodSpend: 15n * UNIT };
    let w = put(world("USDC_ONLY", { terms: terms("USDC_ONLY", { asset: [limit, limit] }) }), "alice", USDC, 100n * UNIT);
    expect(code(() => agentSupply(w, "p", USDC, 10n * UNIT + 1n))).toBe("BadAmount");
    w = agentSupply(w, "p", USDC, 10n * UNIT).world;
    expect(code(() => agentSupply(w, "p", USDC, 5n * UNIT + 1n))).toBe("PeriodCap");
    w = agentSupply({ ...w, now: NOW + 86_400n }, "p", USDC, 10n * UNIT).world;
    expect(code(() => agentSupply(w, "p", USDC, 5n * UNIT + 1n))).toBe("OverBudget");
    expect(code(() => agentSupply({ ...w, now: w.vault.terms.agentExpiresAt }, "p", USDC, UNIT))).toBe("Expired");
    expect(agentWithdraw(w, "p", USDC, 10n * UNIT).out).toBe(10n * UNIT);
    expect(code(() => agentWithdraw(w, "p", USDC, UNIT, UNIT + 1n))).toBe("MinEffect");
    expect(code(() => agentSupply(w, "p", USDC, UNIT, UNIT + 1n))).toBe("MinEffect");
  });
});

describe("one pool with two reserves", () => {
  const both = () => {
    const w = genesis(world("MIXED", { pools: [pool("p", USDC), pool("p", XLM)] }), 100n * UNIT, 400n * UNIT);
    return agentSupply(agentSupply(w, "p", USDC, 80n * UNIT).world, "p", XLM, 300n * UNIT).world;
  };

  it("serves each asset under its own rule, position and leg", () => {
    const w = both();
    expect(w.vault.pools.map((p) => p.bTokens)).toEqual([80n * UNIT, 300n * UNIT]);
    const stuck = structuredClone(w);
    stuck.vault.pools[1]!.liquidity = 0n;
    expect(redeemInKind(stuck, "alice", 100n * UNIT, [0n, 0n], [poolLeg("p", XLM)], "a").out).toEqual([100n * UNIT, 100n * UNIT]);
    let q = requestRedeem(w, "alice", { id: "r", shares: 100n * UNIT, minOut: [0n, 0n], deadline: NOW + 100n }).world;
    q = unwindForExit(unwindForExit(q, "alice", "r", "p", USDC).world, "alice", "r", "p", XLM).world;
    expect(processRedemption(q, "alice", "r").out).toEqual([100n * UNIT, 400n * UNIT]);
    expect(agentWithdraw(w, "p", XLM, UNIT).world.vault.pools[0]!.bTokens).toBe(80n * UNIT);
  });

  it("orders rules by pool and asset, each pair once", () => {
    for (const bad of [[pool("p", XLM), pool("p", USDC)], [pool("p", USDC), pool("p", USDC)]]) {
      expect(code(() => world("MIXED", { pools: bad }))).toBe("BadParams");
    }
  });

  it("never reads a forfeited position, and says an intent is dead when one cannot be read", () => {
    const w = both();
    w.vault.pools[1]!.unreadable = true;
    expect(code(() => redeemInKind(w, "alice", 100n * UNIT, [0n, 0n], [], "a"))).toBe("PoolUnreadable");
    expect(redeemInKind(w, "alice", 100n * UNIT, [0n, 0n], [poolLeg("p", XLM)], "a").out).toEqual([100n * UNIT, 100n * UNIT]);
    let u = put(world("USDC_ONLY"), "alice", USDC, 100n * UNIT);
    u.wallets.set("rcv", [UNIT, 0n]);
    const id = intentId("bob", "rcv", "n");
    u = registerIntent(u, { id, member: "bob", receiver: "rcv", maxAmount: UNIT, minShares: MIN_MINT, mandateHash: HASH, expiresAt: NOW + 10n }, "n", UNIT).world;
    u = agentSupply(u, "p", USDC, 50n * UNIT).world;
    u.vault.pools[0]!.unreadable = true;
    expect(intentLive(u, id)).toBe(false);
  });
});

describe("the smallest arrival an intent accepts", () => {
  const id = intentId("bob", "rcv", "n");
  const intent = (minShares: bigint) =>
    ({ id, member: "bob", receiver: "rcv", maxAmount: 100n * UNIT, minShares, mandateHash: HASH, expiresAt: NOW + 10n });
  const funded = () => {
    const w = put(world("USDC_ONLY"), "alice", USDC, 100n * UNIT);
    w.wallets.set("rcv", [999n * UNIT / 10n, 0n]);
    return w;
  };

  it("refuses an intent that the smallest arrival would not satisfy", () => {
    expect(code(() => registerIntent(funded(), intent(9_995n * UNIT / 100n), "n", 999n * UNIT / 10n))).toBe("MinShares");
    const w = registerIntent(funded(), intent(999n * UNIT / 10n), "n", 999n * UNIT / 10n).world;
    expect(intentLive(w, id)).toBe(true);
    expect(depositFrom(w, "rcv", id, 999n * UNIT / 10n).out).toBe(999n * UNIT / 10n);
    expect(code(() => registerIntent(funded(), intent(MIN_MINT), "n", 101n * UNIT))).toBe("BadAmount");
  });

  it("is dead once that arrival no longer mints enough, though a larger one would", () => {
    const w = registerIntent(funded(), intent(90n * UNIT), "n", 92n * UNIT).world;
    w.vault.free[USDC] += 4n * UNIT;
    w.vault.balance[USDC] += 4n * UNIT;
    expect(intentLive(w, id)).toBe(false);
  });
});

describe("priced room over the life of the vault", () => {
  it("is not given back by new terms", () => {
    const caps = { bps: 1_000n, amount: 1_000_000n * UNIT };
    const t = terms("MIXED", { mixed: mixedTerms({ caps: { op: caps, member: caps, period: caps, lifeBps: 1_000n } }) });
    let w = genesis(world("MIXED", { terms: t }), 1_000n * UNIT, 4_000n * UNIT);
    w = put(w, "bob", USDC, 200n * UNIT);
    w.vault.terms = { ...t, hash: "mandate-2" };
    w = { ...w, now: NOW + 86_400n, feeds: feeds(2_500_000n, 2_500_000n, NOW + 86_400n) };
    expect(code(() => deposit(w, args("carol", USDC, 200n * UNIT, { mandateHash: "mandate-2" })))).toBe("PricedCap");
    expect(w.vault.pricedLifePpm).toBe(90_091n);
    expect(lossBounds(w.vault.terms, w.now, w.vault.pricedLifePpm).lifeBps).toBe(100n);
    // Both assets in ratio, and every exit, are unaffected.
    expect(code(() => depositRatio(w, { ...args("carol", USDC, 0n, { mandateHash: "mandate-2" }), maxIn: [UNIT, 4n * UNIT] }))).toBe("OK");
    expect(code(() => redeemInKind(w, "bob", sharesOf(w.vault, "bob"), [0n, 0n], [], "out"))).toBe("OK");
  });
});

describe("new terms and holders outside them", () => {
  const DAY = 86_400n;
  const next = (members: string[]) => terms("USDC_ONLY", { hash: "mandate-2", members });
  /** alice, bob and carol hold shares; `members` are the active ones. */
  const group = (members: string[]) => {
    let w = world("USDC_ONLY");
    for (const m of ["alice", "bob", "carol"]) w = put(w, m, USDC, 10n * UNIT);
    w.vault.terms = { ...w.vault.terms, members };
    return w;
  };
  const approved = (w: World, proposal: string[], who: string[]) => {
    w = propose(w, "alice", next(proposal), NOW + 30n * DAY).world;
    for (const m of who) w = approve(w, m, "mandate-2").world;
    return w;
  };
  const at = (w: World, secs: bigint): World => ({ ...w, now: NOW + secs });

  it("waits seven days for a former holder, who can still leave afterwards", () => {
    const w = approved(group(["alice", "bob"]), ["alice", "bob"], ["alice", "bob"]);
    expect(code(() => activate(at(w, 7n * DAY - 1n), "mandate-2"))).toBe("HolderWait");
    const on = activate(at(w, 7n * DAY), "mandate-2").world;
    expect(on.vault.terms.hash).toBe("mandate-2");
    expect(redeemInKind(on, "carol", 10n * UNIT, [0n, 0n], [], "c").out[USDC]).toBe(10n * UNIT);
    expect(code(() => activate(approve(w, "carol", "mandate-2").world, "mandate-2"))).toBe("OK");
  });

  it("still needs the signature of an active holder being removed, and of every proposed member", () => {
    const removing = approved(group(["alice", "bob", "carol"]), ["alice", "bob"], ["alice", "bob"]);
    expect(code(() => activate(at(removing, 8n * DAY), "mandate-2"))).toBe("MissingApproval");
    const absent = approved(group(["alice", "bob", "carol"]), ["alice", "bob", "carol"], ["alice", "bob"]);
    expect(code(() => activate(at(absent, 8n * DAY), "mandate-2"))).toBe("MissingApproval");
  });

  it("counts as voters the proposed members and whoever holds shares", () => {
    const w = approved(group(["alice", "bob", "dave"]), ["alice", "bob"], []);
    expect([code(() => approve(w, "carol", "mandate-2")), code(() => approve(w, "dave", "mandate-2"))]).toEqual(["OK", "NotVoter"]);
    // An active member without shares who is being removed neither votes nor, by pausing, discards the proposal.
    expect(pause(w, "dave").world.vault.proposal).not.toBeNull();
    expect(pause(w, "bob").world.vault.proposal).toBeNull();
  });
});

describe("expenses and holders who never approved the terms", () => {
  const DAY = 86_400n;
  const OUT = 7n * DAY;
  const at = (w: World, secs: bigint): World => ({ ...w, now: NOW + secs });
  const next = (hash: string, members: string[]) => terms("USDC_ONLY", { hash, members });
  const sign = (w: World, hash: string, members: string[], who: string[]) => {
    w = propose(w, "alice", next(hash, members), w.now + 30n * DAY).world;
    for (const m of who) w = approve(w, m, hash).world;
    return w;
  };
  /** alice, bob and carol hold. carol signs `mandate-1b`, which drops her; `mandate-2` then passes without her. */
  const passedOver = (carol = 10n * UNIT) => {
    let w = world("USDC_ONLY");
    w = put(put(put(w, "alice", USDC, 30n * UNIT), "bob", USDC, 30n * UNIT), "carol", USDC, carol);
    w = activate(sign(w, "mandate-1b", ["alice", "bob"], ["alice", "bob", "carol"]), "mandate-1b").world;
    w = sign(w, "mandate-2", ["alice", "bob"], ["alice", "bob"]);
    expect(code(() => activate(at(w, OUT - 1n), "mandate-2"))).toBe("HolderWait");
    return activate(at(w, OUT), "mandate-2").world;
  };
  const later = (w: World) => at(w, 2n * OUT);

  it("refuses an expense while any holder has not approved, and nothing else", () => {
    const w = passedOver();
    expect(code(() => payExpense(w, USDC, UNIT))).toBe("HolderUnapproved");
    expect(code(() => agentSupply(w, "p", USDC, UNIT))).toBe("OK");
    expect(code(() => redeemInKind(w, "carol", UNIT, [0n, 0n], [], "x"))).toBe("OK");
    expect(code(() => deposit(w, args("alice", USDC, UNIT, { mandateHash: "mandate-2", deadline: w.now + 1n })))).toBe("OK");
    expect(code(() => pause(w, "bob"))).toBe("OK");
    // Her own exit, or her approval of a later version, lifts it.
    const gone = redeemInKind(w, "carol", 10n * UNIT, [0n, 0n], [], "y").world;
    expect(code(() => payExpense(gone, USDC, UNIT))).toBe("OK");
    const signed = activate(sign(w, "mandate-3", ["alice", "bob"], ["alice", "bob", "carol"]), "mandate-3").world;
    expect(code(() => payExpense(signed, USDC, UNIT))).toBe("OK");
  });

  it("pays a former holder out at the ordinary exit's amounts, after seven days, to her alone", () => {
    const w = passedOver();
    expect(code(() => payOutFormer(at(w, 2n * OUT - 1n), "alice", "carol"))).toBe("PayoutTooSoon");
    const ordinary = redeemInKind(later(w), "carol", 10n * UNIT, [0n, 0n], [], "x");
    const paid = payOutFormer(later(w), "bob", "carol");
    expect(paid.out).toEqual(ordinary.out);
    expect(walletOf(paid.world, "carol")).toEqual(walletOf(ordinary.world, "carol"));
    expect(walletOf(paid.world, "bob")).toEqual(walletOf(w, "bob"));
    expect([sharesOf(paid.world.vault, "carol"), paid.world.vault.totalShares]).toEqual([0n, 60n * UNIT]);
    expect(code(() => payExpense(paid.world, USDC, UNIT))).toBe("OK");
    expect(code(() => payOutFormer(paid.world, "bob", "carol"))).toBe("InsufficientShares");
  });

  it("is only for a member to use, on a holder in neither list who did not approve", () => {
    const w = later(passedOver());
    expect(code(() => payOutFormer(w, "carol", "carol"))).toBe("NotMember");
    expect(code(() => payOutFormer(w, "dave", "carol"))).toBe("NotMember");
    expect(code(() => payOutFormer(w, "alice", "bob"))).toBe("NotFormerHolder");
    const pending = propose(w, "alice", next("mandate-3", ["alice", "bob", "carol"]), w.now + DAY).world;
    expect(code(() => payOutFormer(pending, "alice", "carol"))).toBe("NotFormerHolder");
    expect(code(() => payOutFormer(at(pending, 2n * OUT + DAY), "alice", "carol"))).toBe("OK");
    const agreed = activate(sign(w, "mandate-3", ["alice", "bob"], ["alice", "bob", "carol"]), "mandate-3").world;
    expect(code(() => payOutFormer(at(agreed, 4n * OUT), "alice", "carol"))).toBe("HolderApproved");
  });

  it("counts the seven days from the activation of the terms in force", () => {
    const w = later(passedOver());
    const again = activate(at(sign(w, "mandate-3", ["alice", "bob"], ["alice", "bob"]), 3n * OUT), "mandate-3").world;
    expect(code(() => payOutFormer(at(again, 4n * OUT - 1n), "alice", "carol"))).toBe("PayoutTooSoon");
    expect(code(() => payOutFormer(at(again, 4n * OUT), "alice", "carol"))).toBe("OK");
  });

  it("changes nothing when a leg cannot be paid, or while she has queued an exit", () => {
    const w = later(passedOver(40n * UNIT));
    const lent = agentSupply(w, "p", USDC, 80n * UNIT).world;
    lent.vault.pools[0]!.liquidity = 0n;
    // Her own exit would take the whole claim from cash; this one will not.
    expect(code(() => redeemInKind(lent, "carol", 40n * UNIT, [0n, 0n], [], "x"))).toBe("InsufficientLiquidity");
    const small = later(passedOver());
    const dry = agentSupply(small, "p", USDC, 35n * UNIT).world;
    dry.vault.pools[0]!.liquidity = 0n;
    expect(code(() => redeemInKind(dry, "carol", 10n * UNIT, [0n, 0n], [], "x"))).toBe("OK");
    expect(code(() => payOutFormer(dry, "alice", "carol"))).toBe("InsufficientLiquidity");
    const stuck = structuredClone(w);
    stuck.blocked.add("carol");
    expect(code(() => payOutFormer(stuck, "alice", "carol"))).toBe("TransferFailed");
    expect([sharesOf(stuck.vault, "carol"), code(() => payExpense(stuck, USDC, UNIT))]).toEqual([40n * UNIT, "HolderUnapproved"]);
    const queued = requestRedeem(w, "carol", { id: "q", shares: 1n, minOut: [0n, 0n], deadline: w.now + DAY }).world;
    expect(code(() => payOutFormer(queued, "alice", "carol"))).toBe("HolderQueued");
    // Paid by the queue, or cancelled by anyone after its deadline; then the rest goes.
    const processed = processRedemption(queued, "carol", "q").world;
    expect(payOutFormer(processed, "alice", "carol").out).toEqual([40n * UNIT - 1n, 0n]);
    const expired = cancelRedeem(at(queued, 3n * OUT), "alice", "carol", "q").world;
    expect(payOutFormer(expired, "alice", "carol").out).toEqual([40n * UNIT, 0n]);
  });

  it("never touches cash earmarked for another member", () => {
    let w = later(passedOver(40n * UNIT));
    w = requestRedeem(w, "alice", { id: "q", shares: 30n * UNIT, minOut: [0n, 0n], deadline: w.now + DAY }).world;
    w = agentSupply(w, "p", USDC, 40n * UNIT).world;
    w.vault.earmarked[USDC] = 30n * UNIT;
    w.vault.requests.get("alice/q")!.earmark[USDC] = 30n * UNIT;
    expect(code(() => payOutFormer(w, "bob", "carol"))).toBe("OK");
    w.vault.earmarked[USDC] = 55n * UNIT;
    w.vault.requests.get("alice/q")!.earmark[USDC] = 55n * UNIT;
    expect(code(() => payOutFormer(w, "bob", "carol"))).toBe("InsufficientLiquidity");
  });

  it("works while paused, rounds down, and removes dust worth nothing", () => {
    let w = later(passedOver(MIN_MINT));
    w = redeemInKind(w, "carol", MIN_MINT - 1n, [0n, 0n], [], "x").world;
    // A rate below par, so one share is worth less than one atom.
    w = agentSupply(w, "p", USDC, 30n * UNIT).world;
    w.vault.pools[0]!.rate = 900_000_000_000n;
    expect(code(() => redeemInKind(w, "carol", 1n, [0n, 0n], [], "y"))).toBe("NothingToPay");
    w = pause(w, "alice").world;
    const paid = payOutFormer(w, "alice", "carol");
    expect([paid.out, sharesOf(paid.world.vault, "carol")]).toEqual([[0n, 0n], 0n]);
  });

  it("pays the last holder everything, frees her place, and lets her join again", () => {
    let w = later(passedOver());
    w = agentSupply(w, "p", USDC, 40n * UNIT).world;
    w = redeemInKind(redeemInKind(w, "alice", 30n * UNIT, [0n, 0n], [], "a").world, "bob", 30n * UNIT, [0n, 0n], [], "b").world;
    const paid = payOutFormer(w, "alice", "carol").world;
    expect([paid.vault.totalShares, paid.vault.pools[0]!.bTokens, paid.vault.free[USDC], paid.vault.balance[USDC]]).toEqual([0n, 0n, 0n, 0n]);
    let back = activate(sign(paid, "mandate-3", ["alice", "bob", "carol"], ["alice", "bob", "carol"]), "mandate-3").world;
    back = deposit(back, args("carol", USDC, 5n * UNIT, { mandateHash: "mandate-3", deadline: back.now + 1n, opId: "again" })).world;
    expect(sharesOf(back.vault, "carol")).toBe(5n * UNIT);
    expect(code(() => payExpense(back, USDC, UNIT))).toBe("OK");
  });

  it("pays out an owner of a priced deposit without a price", () => {
    let w = genesis(world("MIXED"), 1_000n * UNIT, 4_000n * UNIT);
    w = put(w, "carol", USDC, 50n * UNIT);
    const members = w.vault.terms.members.filter((m) => m !== "carol");
    const drop = (hash: string, who: readonly string[]) => {
      w = propose(w, members[0]!, terms("MIXED", { hash, members }), w.now + 30n * DAY).world;
      for (const m of who) w = approve(w, m, hash).world;
    };
    drop("mandate-1b", [...members, "carol"]);
    w = activate(w, "mandate-1b").world;
    drop("mandate-2", members);
    w = activate(at(w, OUT), "mandate-2").world;
    w = { ...at(w, 2n * OUT), feeds: {} as World["feeds"] };
    const life = w.vault.pricedLifePpm;
    const paid = payOutFormer(w, members[0]!, "carol");
    expect([paid.out[USDC] > 0n, paid.out[XLM] > 0n, paid.world.vault.pricedLifePpm]).toEqual([true, true, life]);
  });

  it("has no way round: approvals die with their proposal, and expired terms or a broken pool change only what must", () => {
    const w = later(passedOver());
    // A signature on a proposal that was replaced counts for nothing.
    let re = approve(propose(w, "alice", next("mandate-3", ["alice", "bob"]), w.now + DAY).world, "carol", "mandate-3").world;
    re = sign(re, "mandate-4", ["alice", "bob"], ["alice", "bob"]);
    re = activate(at(re, re.now - NOW + OUT), "mandate-4").world;
    expect(code(() => payExpense(re, USDC, UNIT))).toBe("HolderUnapproved");
    // Members can still pay her out when the terms have expired or an active member has paused.
    const old = { ...w, now: w.vault.terms.expiresAt };
    expect(code(() => payOutFormer(old, "alice", "carol"))).toBe("OK");
    // A pool that cannot be read stops the payout and leaves everything as it was.
    const broken = structuredClone(agentSupply(w, "p", USDC, UNIT).world);
    broken.vault.pools[0]!.unreadable = true;
    expect(code(() => payOutFormer(broken, "alice", "carol"))).toBe("PoolUnreadable");
    expect(sharesOf(broken.vault, "carol")).toBe(10n * UNIT);
  });

  it("lets a hostile former holder hold expenses back only by signing again and again", () => {
    let w = later(passedOver());
    w = requestRedeem(w, "carol", { id: "r1", shares: 1n, minOut: [UNIT, 0n], deadline: w.now + 30n * DAY }).world;
    expect(code(() => payOutFormer(w, "alice", "carol"))).toBe("HolderQueued");
    expect(code(() => cancelRedeem(w, "alice", "carol", "r1"))).toBe("NotOwner");
    const after = at(w, w.now - NOW + 30n * DAY + 1n);
    const freed = cancelRedeem(after, "alice", "carol", "r1").world;
    expect(payOutFormer(freed, "alice", "carol").out).toEqual([10n * UNIT, 0n]);
  });

  it("refuses a priced deposit while any holder has not approved, but no ratio deposit or exit", () => {
    let w = genesis(world("MIXED"), 1_000n * UNIT, 4_000n * UNIT);
    w = put(w, "carol", USDC, 50n * UNIT);
    const members = w.vault.terms.members.filter((m) => m !== "carol");
    const drop = (hash: string, who: readonly string[]) => {
      w = propose(w, members[0]!, terms("MIXED", { hash, members }), w.now + 30n * DAY).world;
      for (const m of who) w = approve(w, m, hash).world;
    };
    drop("mandate-1b", [...members, "carol"]);
    w = activate(w, "mandate-1b").world;
    const buy = (x: World, hash: string) =>
      deposit(x, args(members[0]!, USDC, 20n * UNIT, { mandateHash: hash, deadline: x.now + 1n }));
    expect(code(() => buy(w, "mandate-1b"))).toBe("OK");
    drop("mandate-2", members);
    w = activate(at(w, OUT), "mandate-2").world;
    w = { ...w, feeds: feeds(2_500_000n, 2_500_000n, w.now) };
    expect(code(() => buy(w, "mandate-2"))).toBe("HolderUnapproved");
    expect(code(() => depositRatio(w, {
      ...args(members[0]!, USDC, 0n, { mandateHash: "mandate-2", deadline: w.now + 1n }), maxIn: [UNIT, 4n * UNIT],
    }))).toBe("OK");
    expect(code(() => redeemInKind(w, "carol", UNIT, [0n, 0n], [], "x"))).toBe("OK");
    const paid = payOutFormer(at(w, 2n * OUT), members[0]!, "carol").world;
    expect(code(() => buy({ ...paid, feeds: feeds(2_500_000n, 2_500_000n, paid.now) }, "mandate-2"))).toBe("OK");
  });

  it("supplies nothing for a group without shares", () => {
    let w = put(world("USDC_ONLY"), "alice", USDC, UNIT);
    w = redeemInKind(w, "alice", UNIT, [0n, 0n], [], "x").world;
    expect(code(() => agentSupply(w, "p", USDC, UNIT))).toBe("Insolvent");
  });

  it("never makes a holder a former one without their own signature", () => {
    const names = ["alice", "bob", "carol", "dave"];
    const step = fc.record({
      kind: fc.constantFrom(
        "propose", "approve", "approve", "approve", "activate", "activate", "deposit", "redeem", "queue", "payout", "payout", "payout", "wait", "round", "round", "round",
      ),
      who: fc.constantFrom(...names), list: fc.subarray(names, { minLength: 1 }),
      /** In a `round`: who signs besides the proposed members. */
      signers: fc.subarray(names),
    });
    let passed = 0;
    let dropped = 0;
    let paidOut = 0;
    fc.assert(fc.property(fc.array(step, { minLength: 60, maxLength: 120 }), (steps) => {
      let w = world("USDC_ONLY");
      for (const m of names) w = put(w, m, USDC, 10n * UNIT);
      /** hash -> who signed it themselves. */
      const signed = new Map<string, Set<string>>();
      steps.forEach((s, i) => {
        const before = w.vault;
        const open = before.proposal?.terms.hash ?? "none";
        try {
          switch (s.kind) {
            case "propose": w = propose(w, s.who, next(`h${i}`, s.list), w.now + 60n * DAY).world; signed.set(`h${i}`, new Set()); break;
            case "approve": w = approve(w, s.who, open).world; signed.get(open)!.add(s.who); break;
            case "activate": w = activate(w, open).world; passed += 1; break;
            case "deposit": w = deposit(w, args(s.who, USDC, UNIT, { mandateHash: before.terms.hash, deadline: w.now + 1n, opId: `d${i}` })).world; break;
            case "redeem": w = redeemInKind(w, s.who, sharesOf(before, s.who), [0n, 0n], [], `r${i}`).world; break;
            case "queue": w = requestRedeem(w, s.who, { id: `q${i}`, shares: 1n, minOut: [0n, 0n], deadline: w.now + DAY }).world; break;
            case "payout": {
              // Mostly aimed at someone the call could accept; sometimes at anybody.
              const holder = names.find((m) => !before.terms.members.includes(m) && sharesOf(before, m) > 0n) ?? s.list[0]!;
              w = payOutFormer(w, s.who, s.list.length > 2 ? s.list[0]! : holder).world;
              const out = names.find((m) => sharesOf(before, m) > 0n && sharesOf(w.vault, m) === 0n)!;
              paidOut += 1;
              expect([before.terms.members.includes(out), signed.get(before.terms.hash)?.has(out) ?? true]).toEqual([false, false]);
              break;
            }
            case "wait": w = at(w, w.now - NOW + 4n * DAY); break;
            // A whole vote: proposed, signed, left for eight days and activated if it can be.
            case "round": {
              w = propose(w, s.who, next(`h${i}`, s.list), w.now + 60n * DAY).world;
              signed.set(`h${i}`, new Set());
              for (const m of new Set([...s.list, ...s.signers])) {
                if (s.list.includes(m) || sharesOf(w.vault, m) > 0n) {
                  w = approve(w, m, `h${i}`).world;
                  signed.get(`h${i}`)!.add(m);
                }
              }
              w = activate(at(w, w.now - NOW + 8n * DAY), `h${i}`).world;
              passed += 1;
              break;
            }
          }
        } catch (e) {
          if (!(e instanceof Refused)) throw e;
        }
        for (const m of names) {
          const was = before.terms.members.includes(m);
          if (was && !w.vault.terms.members.includes(m) && sharesOf(w.vault, m) > 0n) {
            dropped += 1;
            expect(signed.get(w.vault.terms.hash)!.has(m)).toBe(true);
          }
        }
      });
    }), { numRuns: 1_000, seed: 7 });
    expect(passed).toBeGreaterThan(20);
    console.log(`random votes: ${passed} activations, ${dropped} holders signed out, ${paidOut} paid out`);
    // Both halves of the claim were really exercised.
    expect([dropped > 0, paidOut > 10]).toEqual([true, true]);
  });
});

describe("pool rules", () => {
  const limits: PoolRule[] = [{ pool: "p", asset: USDC, maxExposureBps: 8_000n }, { pool: "q", asset: USDC, maxExposureBps: 1_000n }];
  const two = () => put(
    world("USDC_ONLY", { pools: [pool("p", USDC), pool("q", USDC)], terms: terms("USDC_ONLY", { pools: limits }) }),
    "alice", USDC, 100n * UNIT,
  );

  it("limits exposure per (pool, asset), and lends only where the terms have a rule", () => {
    const w = two();
    expect(code(() => agentSupply(w, "q", USDC, 11n * UNIT))).toBe("Exposure");
    expect(code(() => agentSupply(w, "p", USDC, 80n * UNIT))).toBe("OK");
    const dropped = two();
    dropped.vault.terms = { ...dropped.vault.terms, pools: [limits[0]!] };
    expect(code(() => agentSupply(dropped, "q", USDC, UNIT))).toBe("UnknownPool");
    expect(code(() => agentWithdraw(dropped, "q", USDC, UNIT))).toBe("UnknownPool");
  });

  it("refuses the mandate and the group's other contracts as a pool or payee", () => {
    for (const name of ["mandate", "vault", "authority", "usdc", "xlm"]) {
      const rule: PoolRule[] = [{ pool: name, asset: USDC, maxExposureBps: 1_000n }];
      expect(code(() => propose(two(), "alice", terms("USDC_ONLY", { hash: "m2", pools: rule }), NOW + 10n))).toBe("BadParams");
      expect(code(() => propose(two(), "alice", terms("USDC_ONLY", { hash: "m2", expensePayee: name }), NOW + 10n))).toBe("BadParams");
    }
  });

  it("never blocks a withdrawal because cash is below the reserve", () => {
    const w = agentSupply(two(), "p", USDC, 80n * UNIT).world;
    w.vault.free[USDC] = 0n;
    w.vault.balance[USDC] = 0n;
    expect(code(() => agentSupply(w, "p", USDC, 1n))).not.toBe("OK");
    expect(code(() => agentWithdraw(w, "p", USDC, 1n))).toBe("OK");
  });
});

describe("queue", () => {
  it("waits for a pool that cannot pay, keeps others able to leave, and pays once it can", () => {
    let w = put(put(world("USDC_ONLY"), "alice", USDC, 100n * UNIT), "bob", USDC, 100n * UNIT);
    w = agentSupply(w, "p", USDC, 160n * UNIT).world;
    w.vault.pools[0]!.liquidity = 0n;
    w = requestRedeem(w, "alice", { id: "r1", shares: 100n * UNIT, minOut: [99n * UNIT, 0n], deadline: NOW + 100n }).world;
    expect(code(() => processRedemption(w, "alice", "r1"))).toBe("InsufficientLiquidity");
    expect(redeemInKind(w, "bob", 100n * UNIT, [0n, 0n], ["p/0"], "f").out).toEqual([20n * UNIT, 0n]);
    w.vault.pools[0]!.liquidity = 160n * UNIT;
    w = unwindForExit(w, "alice", "r1", "p", USDC).world;
    expect(code(() => cancelRedeem(w, "bob", "alice", "r1"))).toBe("NotOwner");
    expect(processRedemption(w, "alice", "r1").out).toEqual([100n * UNIT, 0n]);
    expect(cancelRedeem({ ...w, now: NOW + 101n }, "bob", "alice", "r1").world.vault.locked).toBe(0n);
  });
});

/** A random history. The true price `t` moves; both sources stay within 1% of it, so the 2% haircut covers it. */
const step = fc.record({
  kind: fc.constantFrom("deposit", "priced", "ratio", "redeem", "request", "unwind", "process", "cancel", "excess",
    "supply", "withdraw", "expense", "gain", "loss", "illiquid", "price", "donate", "clawback", "wait"),
  member: fc.constantFrom(...MEMBERS),
  asset: fc.constantFrom<Asset>(0, 1),
  amount: fc.bigInt(1n, 500n * UNIT),
  part: fc.bigInt(1n, 10_000n),
  e1: fc.bigInt(-99n, 99n),
  e2: fc.bigInt(-99n, 99n),
});

const total = (w: World, a: Asset) =>
  [...w.wallets.values()].reduce((n, p) => n + p[a], 0n) + w.vault.balance[a]
  + w.vault.pools.filter((p) => p.asset === a).reduce((n, p) => n + p.liquidity, 0n);

function checkBooks(w: World): void {
  const v = w.vault;
  expect([...v.shares.values()].reduce((n, s) => n + s, 0n)).toBe(v.totalShares);
  expect([...v.requests.values()].reduce((n, r) => n + r.shares, 0n)).toBe(v.locked);
  for (const m of MEMBERS) expect(lockedOf(v, m) <= sharesOf(v, m)).toBe(true);
  for (const a of [USDC, XLM] as const) {
    const held = [...v.requests.values()].reduce((n, r) => n + (r.epoch[a] === v.earmarkEpoch[a] ? r.earmark[a] : 0n), 0n);
    expect(v.earmarked[a]).toBe(held);
    expect(v.earmarked[a] <= v.free[a]).toBe(true);
    expect(v.free[a] <= v.balance[a]).toBe(true);
  }
}

/** Every member can leave with free shares: no price, no live mandate, no agent. A stuck pool is given up. */
function checkExit(w: World): void {
  const dead: World = structuredClone(w);
  dead.vault.paused = true;
  dead.vault.agentRevoked = true;
  dead.now += 10n ** 9n;
  dead.feeds = { reflectorXlm: null, reflectorUsdc: null, chainlinkXlm: null, chainlinkUsdc: null };
  for (const [m, s] of dead.vault.shares) {
    const free = s - lockedOf(dead.vault, m);
    if (free === 0n) continue;
    const stuck = dead.vault.pools.filter((p) => p.liquidity < (p.bTokens * p.rate) / 10n ** 12n).map((p) => poolLeg(p.id, p.asset));
    expect(["OK", "NothingToPay"]).toContain(code(() => redeemInKind(dead, m, free, [0n, 0n], [...stuck, "RESERVED_USDC", "RESERVED_XLM"], "exit-check")));
  }
}

/** No member other than the actor loses: per asset when no price was read, in value at the true price otherwise. */
function checkOthers(before: World, after: World, priced: boolean, t: bigint): void {
  const s0 = before.vault.totalShares, s1 = after.vault.totalShares;
  if (s0 === 0n || s1 === 0n) return;
  const slack = BigInt(before.vault.pools.length);
  const h = (w: World, a: Asset) => holdings(w.vault, a);
  if (!priced) {
    for (const a of [USDC, XLM] as const) expect((h(after, a) + slack) * s0 >= h(before, a) * s1).toBe(true);
  } else {
    const value = (w: World) => h(w, USDC) * 10_000_000n + h(w, XLM) * t;
    expect((value(after) + slack * (10_000_000n + t)) * s0 >= value(before) * s1).toBe(true);
  }
}

function run(mode: Mode, steps: ReadonlyArray<Step>): Record<string, number> {
  let w = world(mode);
  let t = 2_500_000n;
  let n = 0;
  const done: Record<string, number> = {};
  const ids = new Map<string, string>();
  if (mode === "MIXED") w = genesis(w, 1_000n * UNIT, 4_000n * UNIT);
  for (const s of steps) {
    const only: Asset = mode === "USDC_ONLY" ? USDC : mode === "XLM_ONLY" ? XLM : s.asset;
    const mine = sharesOf(w.vault, s.member);
    const shares = (s.kind === "request" && s.part % 2n ? mine - lockedOf(w.vault, s.member) : (mine * s.part) / 10_000n) || 1n;
    const poolId = mode === "MIXED" ? (only === USDC ? "pu" : "px") : "p";
    const id = `h${++n}`;
    const asked = ids.get(s.member) ?? "none";
    const before = w;
    let priced = false;
    let checked = true;
    try {
      switch (s.kind) {
        case "deposit": w = deposit(w, args(s.member, only, s.amount, { opId: id, allowPriced: false })).world; break;
        case "priced": {
          if (mode !== "MIXED") continue;
          priced = true;
          const size = ((holdings(w.vault, USDC) + holdings(w.vault, XLM) / 4n) * s.part) / 150_000n;
          w = deposit(w, args(s.member, only, only === USDC ? size : size * 4n, { opId: id })).world;
          break;
        }
        case "ratio": w = depositRatio(w, { ...args(s.member, only, 0n, { opId: id }), maxIn: [s.amount, s.amount * 4n] }).world; break;
        case "redeem": w = redeemInKind(w, s.member, shares, [0n, 0n], [], id).world; break;
        case "request":
          w = requestRedeem(w, s.member, { id, shares, minOut: [0n, 0n], deadline: w.now + 86_400n }).world;
          ids.set(s.member, id);
          break;
        case "unwind": {
          const open = [...w.vault.requests.values()];
          const r = open[Number(s.part) % (open.length || 1)];
          w = unwindForExit(w, r?.member ?? s.member, r?.id ?? "none", poolId, only).world;
          checked = false;
          break;
        }
        case "process": w = processRedemption(w, s.member, asked).world; break;
        case "cancel": w = cancelRedeem(w, s.member, s.member, asked).world; break;
        case "excess": w = releaseExcess(w, s.member, asked).world; break;
        case "supply": w = agentSupply(w, poolId, only, s.part % 2n ? s.amount : (holdings(w.vault, only) * (5_000n + s.part / 4n)) / 10_000n).world; checked = false; break;
        case "withdraw": w = agentWithdraw(w, poolId, only, s.amount).world; checked = false; break;
        case "expense": w = payExpense(w, only, (s.amount % (5n * UNIT)) + 1n).world; checked = false; break;
        case "gain": case "loss": {
          w = structuredClone(w);
          const p = w.vault.pools.find((x) => x.id === poolId)!;
          p.rate = (p.rate * (10_000n + (s.kind === "gain" ? 1n : -1n) * (s.part % 500n))) / 10_000n;
          w = synced(w);
          checked = false;
          break;
        }
        case "illiquid": {
          w = structuredClone(w);
          w.vault.pools.find((x) => x.id === poolId)!.liquidity = s.part > 5_000n ? 10n ** 18n : s.amount;
          checked = false;
          break;
        }
        case "price": t = (t * (10_000n + s.e1 * 10n)) / 10_000n || 1n; checked = false; break;
        case "donate": w = structuredClone(w); w.vault.balance[only] += s.amount; checked = false; break;
        case "clawback":
          w = structuredClone(w);
          w.vault.balance[only] -= (w.vault.balance[only] * (s.part % 100n)) / 10_000n;
          w = synced(w);
          checked = false;
          break;
        case "wait": w = { ...w, now: w.now + (s.amount % 90_000n) * (s.part % 16n + 1n) }; checked = false; break;
      }
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      // A refusal is all or nothing by construction: the state was never replaced.
      w = before;
      continue;
    }
    done[s.kind] = (done[s.kind] ?? 0) + 1;
    // Both sources within 1% of the true price and within 2% of each other.
    w = { ...w, feeds: feeds((t * (10_000n + s.e1)) / 10_000n, (t * (10_000n + s.e2)) / 10_000n, w.now) };
    checkBooks(w);
    if (checked) checkOthers(before, w, priced, priced ? trueAt(before.feeds, t) : t);
    // Money only moves between wallets, the vault and the pools.
    if (!["donate", "clawback", "illiquid"].includes(s.kind)) {
      for (const a of [USDC, XLM] as const) expect(total(w, a)).toBe(total(before, a));
    }
    if (n % 10 === 0) checkExit(w);
  }
  checkExit(w);
  return done;
}
type Step = { kind: string; member: (typeof MEMBERS)[number]; asset: Asset; amount: bigint; part: bigint; e1: bigint; e2: bigint };

/** The true price a priced step is judged at: the middle of what its feeds said, so inside the band. */
function trueAt(f: World["feeds"], fallback: bigint): bigint {
  const r = f.reflectorXlm, c = f.chainlinkXlm;
  return r && c ? (r.price / 10n ** 7n + c.price / 10n ** 11n) / 2n : fallback;
}

describe("long random histories", () => {
  for (const mode of ["USDC_ONLY", "XLM_ONLY", "MIXED"] as const) {
    it(`${mode}: books balance, money is conserved, nobody gains from another, exit is always possible`, () => {
      const seen: Record<string, number> = {};
      fc.assert(fc.property(fc.array(step, { minLength: 150, maxLength: 300, size: "max" }), (steps) => {
        const first = steps.map((s, i) => (i < 4 ? { ...s, kind: "deposit" as const, amount: 100n * UNIT + s.amount } : s));
        for (const [k, v] of Object.entries(run(mode, first))) seen[k] = (seen[k] ?? 0) + v;
      }), { numRuns: 150, seed: 7 });
      // The histories really did exercise the paths.
      const paths = ["ratio", "redeem", "request", "unwind", "process", "supply", "expense"];
      for (const k of mode === "MIXED" ? [...paths, "priced"] : [...paths, "deposit"]) expect(seen[k] ?? 0, k).toBeGreaterThan(k === "unwind" ? 10 : 50);
    }, 240_000);
  }
});

describe("preview", () => {
  it("says what deposit does", () => {
    const w = put(world("MIXED"), "alice", USDC, 100n * UNIT);
    const q = previewDeposit(w, XLM, 40n * UNIT);
    expect(deposit(w, args("bob", XLM, 40n * UNIT)).out).toBe(q.shares);
  });
});
