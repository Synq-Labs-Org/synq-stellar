/**
 * Share accounting with liabilities at LOCAL_UPSTREAM: seeded sequences of deposit, exit, supply, borrow, repay and
 * interest on the release vault and real Blend v2 pool WASM (`../blend-host`), with a one-founder group (the only kind
 * that may borrow), compared step by step with the accounting reference model (`tests/model/accounting`).
 *
 * The model decides what the members' side must be: shares minted, payouts, idle cash, debt limits. What the pool does
 * is not the model's to say: after each step its receipts and debt are read from the pool, and the accrual of interest
 * is taken from the pool's rates. Where vault and model disagree the model is left as it is; each kind of difference is
 * named below with what the written spec says, counted, and any other difference fails.
 *
 * `DEBT_SEQUENCES` (default 40) and `DEBT_STEPS` (default 70) size the run.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { apply, BPS, buffered, claim, earmarked, nav, newState, PRICE_SCALE, type Op, type Result, type State as Model } from "../../model/accounting/model.ts";
import { available, BlendHost, UNIT, type Info, type Outcome, type State } from "../blend-host/host.ts";

const SEQUENCES = Number(process.env.DEBT_SEQUENCES ?? 40);
const STEPS = Number(process.env.DEBT_STEPS ?? 70);
const DAY = 86_400n;
const n = (v: string) => BigInt(v);
const abs = (v: bigint) => (v < 0n ? -v : v);
const floorAt = (tokens: string, rate: string) => (n(tokens) * n(rate)) / PRICE_SCALE;
const owed = (tokens: string, rate: string) => (n(tokens) * n(rate) + PRICE_SCALE - 1n) / PRICE_SCALE;

/** Vault codes (contracts/group-vault/src/lib.rs) a model refusal may answer to. */
const SAME: Record<string, number[]> = {
  InvalidAmount: [311], BelowMinimum: [311], MinShares: [312], InsufficientShares: [321], UnknownRequest: [322], NotOwner: [323],
  MinOut: [324], InsufficientLiquidity: [325], LiquidReserve: [325, 333], Exposure: [334], DebtLimit: [336], Expired: [308],
};

function random(seed: number) {
  let s = seed >>> 0;
  const next = () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return {
    int: (to: number) => Math.floor(next() * to),
    upto: (max: bigint) => (max <= 0n ? 1n : 1n + (BigInt(Math.floor(next() * 2 ** 32)) * max) / 2n ** 32n),
  };
}

const tally = {
  steps: 0, accepted: 0, refused: 0, byOp: new Map<string, number>(), refusals: new Map<string, number>(), differences: new Map<string, number>(),
  mintsWithDebt: 0, payoutsWithDebt: 0, stepsWithDebt: 0, sequencesWithDebt: 0, interest: 0n, maxDrift: 0n,
};
const count = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);

describe.skipIf(!available)("share conservation with liabilities on the release vault and real Blend pool", () => {
  let host: BlendHost;
  beforeAll(() => { host = new BlendHost(); });
  afterAll(() => { host?.stop(); });

  const must = async (request: Record<string, unknown>) => {
    const r = await host.ask(request);
    expect(r, `${String(request.cmd)} ${String(request.action ?? "")} ${JSON.stringify(r)}`).toMatchObject({ ok: true });
    return r;
  };

  /** A one-founder world with cash in the pool from a third party, and another borrowing it so that interest accrues. */
  async function open(debt: "base" | "foreign", minLiquidBps = 500, maxExposureBps = 10_000): Promise<Info> {
    const info = await host.world({ members: 1, debt, minLiquidBps, maxExposureBps });
    const asset = debt === "base" ? "base" : "other";
    await must({ cmd: "third", who: "lender", type: 0, asset, amount: 2_000n * UNIT });
    await must({ cmd: "third", who: "borrower", type: 2, asset: debt === "base" ? "other" : "base", amount: 20_000n * UNIT });
    await must({ cmd: "third", who: "borrower", type: 4, asset, amount: 1_200n * UNIT });
    return info;
  }

  const read = async (ids: number[]) => host.state(ids);
  const debtOf = (s: State) => owed(s.dBase, s.dRate);

  /** What must hold at every point, from the chain alone. */
  function invariants(s: State, ids: number[], where: string) {
    const v = s.valuation!;
    expect(s.conserved, `${where}: tokens`).toEqual([true, true]);
    expect(n(v.totalShares), `${where}: shares`).toBe(s.shares.reduce((a, b) => a + n(b), 0n));
    expect(n(s.locked[0]!), `${where}: locked`).toBe(s.requests.reduce((a, r) => a + n(r.shares), 0n));
    expect(n(s.locked[0]!) <= n(s.shares[0]!), `${where}: locked within holding`).toBe(true);
    const positions = floorAt(s.bSupply, s.bRate) + floorAt(s.bCollateral, s.bRate);
    expect([n(v.positions), n(v.debt)], `${where}: positions and debt`).toEqual([positions, debtOf(s)]);
    expect(n(v.nav), `${where}: NAV`).toBe(n(v.idle) + positions - debtOf(s) > 0n ? n(v.idle) + positions - debtOf(s) : 0n);
    expect(n(v.idle) <= n(s.vaultBalance), `${where}: tracked cash is there`).toBe(true);
    expect(s.requests.reduce((a, r) => a + n(r.earmarked), 0n) <= n(v.idle), `${where}: earmarks within cash`).toBe(true);
    void ids;
  }

  /** The pool's side of the model: its receipts, rate and debt as the pool has them now. */
  function observe(m: Model, s: State) {
    m.now = BigInt(s.now);
    m.positions[0] = { receipts: n(s.bSupply), num: n(s.bRate), slipBps: 0n, liquidBps: BPS };
    m.positions[1] = { receipts: n(s.bCollateral), num: n(s.bRate), slipBps: 0n, liquidBps: BPS };
    m.debt = debtOf(s);
  }

  it(`keeps the model's shares, payouts and cash over ${SEQUENCES} sequences of ${STEPS} steps`, { timeout: 1_800_000 }, async () => {
    for (let seed = 1; seed <= SEQUENCES; seed++) {
      const r = random(seed);
      const info = await open("base");
      if (seed === 1) console.log(`wasm ${JSON.stringify(info.wasm)}`);
      const model = { current: newState({ members: 1, founders: 1, positions: 2, devBps: 500n, minFirstDeposit: UNIT, minLiquidBps: 500n,
        maxExposureBps: BPS, maxDebt: 500n * UNIT, repayMarginBps: 10n }) };
      model.current.wallets[0] = n((await read([])).wallets[0]!);
      const ids: number[] = [];
      let elapsed = 0n;
      let borrowed = false;

      for (let step = 0; step < STEPS; step++) {
        const before = await read(ids);
        observe(model.current, before);
        const v = before.valuation!;
        const idle = n(v.idle), debt = n(v.debt), navBefore = n(v.nav), total = n(v.totalShares);
        expect(model.current.idle, `seed ${seed} step ${step}: idle`).toBe(idle);
        const free = idle - before.requests.reduce((a, q) => a + n(q.earmarked), 0n);
        const open_ = before.requests.map((q) => q.id);
        const id = open_.length ? open_[r.int(open_.length)]! : 999;

        // What to do next, leaning towards things that can succeed.
        type Step = { name: string; request: Record<string, unknown>; model?: Op; ids?: boolean };
        const agent = (action: string, amount: bigint, op: Op): Step => ({ name: action, request: { cmd: "exec", action, amount }, model: op });
        const kind = total === 0n ? 0 : r.int(100);
        let s: Step;
        if (kind < 12) { const amount = UNIT + r.upto(300n * UNIT); s = { name: "deposit", request: { cmd: "deposit", member: 0, amount, minShares: 1n }, model: { op: "deposit", member: 0, amount, minShares: 1n } }; }
        else if (kind < 20) { const amount = r.upto(free > 0n ? free : UNIT); s = agent("SUPPLY", amount, { op: "enter", pos: 0, amount }); }
        else if (kind < 29) { const amount = r.upto(free > 0n ? free : UNIT); s = agent("SUPPLY_COLLATERAL", amount, { op: "enter", pos: 1, amount }); }
        else if (kind < 33) { const amount = r.upto(floorAt(before.bSupply, before.bRate)); s = agent("WITHDRAW", amount, { op: "exit", pos: 0, amount }); }
        else if (kind < 37) { const amount = r.upto(floorAt(before.bCollateral, before.bRate)); s = agent("WITHDRAW_COLLATERAL", amount, { op: "exit", pos: 1, amount }); }
        else if (kind < 49) { const amount = r.upto(300n * UNIT); s = agent("BORROW", amount, { op: "borrow", amount }); }
        else if (kind < 57) { const amount = r.int(4) === 0 ? debt + r.upto(debt / 50n + 100n) : r.upto(debt > 0n ? debt : UNIT); s = agent("REPAY", amount, { op: "repay", amount }); }
        else if (kind < 63) { const amount = r.int(4) === 0 ? debt + r.upto(UNIT) : r.upto(debt > 0n ? debt : UNIT); const fromWallet = r.int(2) === 0;
          s = { name: fromWallet ? "repay_debt wallet" : "repay_debt cash", request: { cmd: "repay_debt", member: 0, asset: "base", amount, fromWallet }, ...(fromWallet ? {} : { model: { op: "repay", amount } as Op }) }; }
        else if (kind < 71) { const shares = UNIT + r.upto(n(before.shares[0]!) - n(before.locked[0]!)); const ttl = DAY + r.upto(20n * DAY);
          s = { name: "request", request: { cmd: "request", member: 0, shares, minOut: 0n, ttl }, model: { op: "request_redeem", member: 0, shares, minOut: 0n, ttl } }; }
        else if (kind < 79) s = { name: "redeem", request: { cmd: "redeem", id }, model: { op: "execute_redeem", id } };
        else if (kind < 87) s = { name: "unwind", request: { cmd: "unwind", member: 0, id } };
        else if (kind < 89) s = { name: "cancel", request: { cmd: "cancel", member: 0, id }, model: { op: "cancel_redeem", caller: 0, id } };
        else if (kind < 98 && elapsed < 4n * DAY) { const secs = 600n + r.upto(20_000n); elapsed += secs; s = { name: "advance", request: { cmd: "advance", secs } }; }
        else { const type = r.int(2) === 0 ? 4 : 5; s = { name: "third party", request: { cmd: "third", who: "borrower", type, asset: "base", amount: r.upto(type === 4 ? 300n * UNIT : 100n * UNIT) } }; }

        const where = `seed ${seed} step ${step} ${s.name} ${JSON.stringify(s.request, (_, x: unknown) => (typeof x === "bigint" ? x.toString() : x))}`;
        const result: Outcome = await host.ask(s.request);
        if (result.ok && s.name === "request") ids.push(Number(result.value));
        const after = await read(ids);
        invariants(after, ids, where);
        tally.steps++;
        const navAfter = n(after.valuation!.nav), totalAfter = n(after.valuation!.totalShares), idleAfter = n(after.valuation!.idle), debtAfter = n(after.valuation!.debt);
        if (debt > 0n) tally.stepsWithDebt++;
        borrowed ||= debtAfter > 0n;

        if (s.name === "advance" || s.name === "third party") {
          if (s.name === "advance") tally.interest += debtAfter - debt > 0n ? debtAfter - debt : 0n;
          expect([after.shares, after.wallets, idleAfter], where).toEqual([before.shares, before.wallets, idle]);
          model.current.now = BigInt(after.now);
          continue;
        }

        // The model's two positions are venues, whose value a deposit counts `devBps` higher. These are pool positions,
        // not venues (CONTRACT_ABI.md `deposit`: "equal to NAV without venue positions"), so a deposit is priced with none.
        const cfg = model.current.cfg;
        const predicted: { state: Model; result: Result } | undefined = !s.model ? undefined
          : apply(s.name === "deposit" ? { ...model.current, cfg: { ...cfg, devBps: 0n } } : model.current, s.model);
        if (predicted) predicted.state.cfg = cfg;
        if (!result.ok) {
          tally.refused++;
          // A refused operation changes nothing.
          expect(after, where).toEqual(before);
          count(tally.refusals, `${s.name}: model ${predicted ? (predicted.result.ok ? "accepts" : predicted.result.error) : "none"}, vault ${result.code}`);
        } else {
          tally.accepted++;
          count(tally.byOp, s.name);
        }

        if (s.name === "unwind") {
          const q = model.current.requests.get(id);
          if (!q) { expect(result, where).toMatchObject({ ok: false, code: 322 }); continue; }
          const due = claim(model.current, q.shares);
          const reach = model.current.idle - earmarked(model.current, id);
          // A vault with no position in the pool names that first (UnknownPool), before it looks at the cash.
          if (before.bSupply === "0" && before.bCollateral === "0" && debt === 0n && !result.ok && result.code === 328) continue;
          if (due <= reach) { expect(result, where).toMatchObject({ ok: false, code: 327 }); continue; }
          if (!result.ok) {
            // CONTRACT_ABI.md `unwind_for_exit`: the pool may have no cash (325), or the position backs debt.
            expect([325, 337, 1205, 1207], where).toContain(result.code);
            continue;
          }
          const received = n(result.value!);
          expect(received > 0n && received <= buffered(due) - reach, `${where}: at most claim + buffer - available (${received} of ${buffered(due) - reach})`).toBe(true);
          expect(idleAfter - idle, where).toBe(received);
          expect(n(after.requests.find((x) => x.id === id)!.earmarked), where).toBe(q.earmark + received);
          expect(abs(navAfter - navBefore) <= 3n, `${where}: NAV moved by ${navAfter - navBefore}`).toBe(true);
          q.earmark += received;
          model.current.idle += received;
          continue;
        }

        if (s.name === "repay_debt wallet") {
          if (!result.ok) { expect([debt === 0n ? 326 : 0, 328], where).toContain(result.code); continue; }
          // CONTRACT_ABI.md `repay_debt`: the wallet pays, a surplus is refunded, idle is untouched.
          const paid = n(before.wallets[0]!) - n(after.wallets[0]!);
          expect([idleAfter, totalAfter], where).toEqual([idle, total]);
          expect(abs(debt - debtAfter - n(result.value!)) <= 0n && abs(paid - (debt - debtAfter)) <= 2n, `${where}: paid ${paid}, debt fell ${debt - debtAfter}`).toBe(true);
          expect(abs(navAfter - navBefore - paid) <= 3n, `${where}: NAV`).toBe(true);
          model.current.wallets[0]! -= paid;
          continue;
        }

        const p = predicted!;
        if (result.ok !== p.result.ok) {
          const amount = s.request.amount as bigint;
          const repaying = s.name === "REPAY" || s.name === "repay_debt cash";
          if (repaying && result.ok && !p.result.ok && p.result.error === "RepayTooLarge") {
            // Model only: it bounds a repay ticket to the debt plus a margin. No such bound is in CONTRACT_ABI.md, which
            // says a surplus is refunded; the vault accepts and spends what is owed.
            count(tally.differences, "vault accepts a repayment above the debt that the model refuses as RepayTooLarge");
            expect(idle - idleAfter <= debt + 2n && debtAfter === 0n, `${where}: spends only what is owed`).toBe(true);
            model.current.idle -= idle - idleAfter;
            continue;
          }
          if (repaying && !result.ok && p.result.ok && result.code === 325 && amount > free) {
            // Vault stricter: the ticket or amount, not only what is owed, must fit the unearmarked cash
            // (CONTRACT_ABI.md `repay_debt`: "amount <= unearmarked idle"). The model tests only what would be paid.
            count(tally.differences, "vault refuses a repayment whose stated amount exceeds free cash though the debt fits");
            continue;
          }
          if (s.name === "BORROW" && !result.ok && p.result.ok && result.code === 337) {
            // The model has no oracle or health factor. CONTRACT_ABI.md `execute`: "health >= min_health_bps".
            count(tally.differences, "vault refuses a borrow below the minimum health, which the model does not have");
            continue;
          }
          if (s.name === "WITHDRAW_COLLATERAL" && !result.ok && p.result.ok && (result.code === 337 || result.code === 1205)) {
            count(tally.differences, "a collateral withdrawal that would break health is refused, which the model does not have");
            continue;
          }
          if ((s.name === "BORROW" || s.name === "WITHDRAW" || s.name === "WITHDRAW_COLLATERAL") && !result.ok && p.result.ok && result.code! >= 1200) {
            count(tally.differences, `the pool itself refuses (${result.code}), which the model does not have`);
            continue;
          }
          if ((s.name === "WITHDRAW" || s.name === "WITHDRAW_COLLATERAL" || s.name === "BORROW") && !result.ok && p.result.ok && result.code === 10) {
            count(tally.differences, "the pool lacks the cash (token balance), which the model does not have");
            continue;
          }
          // Exposure is a pool's (CONTRACT_ABI.md `execute`: "pool exposure <= max_exposure_bps"); here one pool is two of
          // the model's positions, so the model's bound is applied to their sum.
          if (s.name.startsWith("SUPPLY") && !result.ok && result.code === 334 && p.result.ok
            && p.state.positions.reduce((a, x) => a + (x.receipts * x.num) / PRICE_SCALE, 0n) > nav(p.state)) continue;
          // The model has no agent lease. CONTRACT_ABI.md `Capability`: 0 < amount <= max_action, and spend limits.
          if (s.request.cmd === "exec" && !result.ok && p.result.ok && result.code! >= 200 && result.code! < 300) {
            count(tally.differences, `the authority refuses over an agent limit (${result.code}), which the model does not have`);
            continue;
          }
          expect.fail(`${where}: model ${p.result.ok ? "accepts" : p.result.error}, vault ${result.ok ? "accepts" : result.code}`);
        }
        if (!result.ok) {
          const error = (p.result as { error: string }).error;
          // Both refuse. An agent's action can be refused first by the authority (2xx) or by the pool itself (1200s, for
          // instance a withdrawal from a position it does not hold, or a repayment with nothing owed).
          if (s.request.cmd === "exec" && (result.code! < 300 || result.code! >= 1200)) continue;
          // `repay_debt` with nothing owed: NothingToPay (326), or UnknownPool (328) with no position at all.
          if (s.name === "repay_debt cash" && debt === 0n) { expect([326, 328], where).toContain(result.code); continue; }
          // Both refuse, for their own reasons: the model that nothing or less is owed, the vault that the stated amount
          // is more than the free cash.
          if ((s.name === "REPAY" || s.name === "repay_debt cash") && result.code === 325 && (s.request.amount as bigint) > free) continue;
          expect(SAME[error] ?? [], `${where}: model ${error}, vault ${result.code}`).toContain(result.code);
          continue;
        }

        if (s.name === "deposit") {
          expect(n(result.value!), `${where}: shares minted`).toBe(p.result.ok ? p.result.value : -1n);
          expect(n(before.wallets[0]!) - n(after.wallets[0]!), where).toBe(s.request.amount);
          // No dilution: the price per share does not fall (up to the atom each floor and ceil may move).
          expect((navAfter + 2n) * total >= navBefore * totalAfter, `${where}: price fell`).toBe(true);
          if (debt > 0n) tally.mintsWithDebt++;
        }
        if (s.name === "redeem") {
          const paid = n(result.value!);
          expect(paid, `${where}: payout`).toBe(p.result.ok ? p.result.value : -1n);
          expect(n(after.wallets[0]!) - n(before.wallets[0]!), where).toBe(paid);
          expect(debtAfter, `${where}: an exit leaves the debt`).toBe(debt);
          expect(navAfter * total >= navBefore * totalAfter - total, `${where}: price fell`).toBe(true);
          if (debt > 0n) tally.payoutsWithDebt++;
        }
        expect([totalAfter, n(after.locked[0]!)], `${where}: shares and locks`).toEqual([p.state.totalShares, [...p.state.requests.values()].reduce((a, q) => a + q.shares, 0n)]);
        if (s.name === "WITHDRAW" || s.name === "WITHDRAW_COLLATERAL") {
          // The pool decides the fill: it pays the amount asked (or the whole position); the model rounds through receipts.
          const drift = abs(idleAfter - p.state.idle);
          if (drift > tally.maxDrift) tally.maxDrift = drift;
          expect(drift <= 1n, `${where}: cash received differs from the model by ${drift}`).toBe(true);
          p.state.idle = idleAfter;
        }
        expect(idleAfter, `${where}: idle`).toBe(p.state.idle);
        if (s.name === "BORROW") { expect(abs(debtAfter - p.state.debt) <= 2n, `${where}: debt`).toBe(true); expect(debtAfter <= 500n * UNIT + 2n, where).toBe(true); }
        if (s.name === "REPAY" || s.name === "repay_debt cash") expect(abs(debtAfter - p.state.debt) <= 2n, `${where}: debt`).toBe(true);
        // Only members' money in or out, interest and the pool's rates move NAV.
        if (s.name !== "deposit" && s.name !== "redeem") expect(abs(navAfter - navBefore) <= 3n, `${where}: NAV moved by ${navAfter - navBefore}`).toBe(true);
        model.current = p.state;
      }
      if (borrowed) tally.sequencesWithDebt++;
    }
    console.log(JSON.stringify({ ...tally, byOp: Object.fromEntries(tally.byOp), refusals: Object.fromEntries(tally.refusals), differences: Object.fromEntries(tally.differences) },
      (_, x: unknown) => (typeof x === "bigint" ? x.toString() : x), 1));
    expect(tally.sequencesWithDebt).toBeGreaterThan(SEQUENCES / 2);
    expect(Math.min(tally.mintsWithDebt, tally.payoutsWithDebt)).toBeGreaterThan(0);
  });

  it("borrows, accrues interest, exits part while owing, repays and exits whole", { timeout: 120_000 }, async () => {
    await open("base", 0);
    await must({ cmd: "deposit", member: 0, amount: 1_000n * UNIT, minShares: 1n });
    await must({ cmd: "exec", action: "SUPPLY_COLLATERAL", amount: 1_000n * UNIT });
    await must({ cmd: "exec", action: "BORROW", amount: 400n * UNIT });
    // A difference the random sequences do not reach: the debt fits the free cash, the stated repayment does not.
    await must({ cmd: "repay_debt", member: 0, asset: "base", amount: UNIT / 10n, fromWallet: true });
    const tight = await read([]);
    const [cash, owes] = [n(tight.valuation!.idle), debtOf(tight)];
    const stated = cash + 1n;
    expect(owes <= cash && stated * BPS <= owes * (BPS + 10n)).toBe(true);
    const model = newState({ members: 1, founders: 1, positions: 2, devBps: 500n, minFirstDeposit: UNIT, minLiquidBps: 0n, maxExposureBps: BPS, maxDebt: 500n * UNIT, repayMarginBps: 10n });
    model.idle = cash;
    model.debt = owes;
    expect(apply(model, { op: "repay", amount: stated }).result).toEqual({ ok: true, value: owes });
    expect(await host.ask({ cmd: "exec", action: "REPAY", amount: stated })).toMatchObject({ ok: false, code: 325 });
    expect(await host.ask({ cmd: "repay_debt", member: 0, asset: "base", amount: stated, fromWallet: false })).toMatchObject({ ok: false, code: 325 });
    const start = await read([]);
    await must({ cmd: "advance", secs: 4n * DAY });
    const later = await read([]);
    invariants(later, [], "after interest");
    expect(debtOf(later)).toBeGreaterThan(debtOf(start));
    // A first quarter leaves while the debt stands: paid at NAV net of it.
    const quarter = 250n * UNIT;
    const id = Number((await must({ cmd: "request", member: 0, shares: quarter, minOut: 0n, ttl: 10n * DAY })).value);
    let s = await read([id]);
    if (n(s.valuation!.idle) < (quarter * n(s.valuation!.nav)) / n(s.valuation!.totalShares)) await must({ cmd: "unwind", member: 0, id });
    s = await read([id]);
    const expected = (quarter * n(s.valuation!.nav)) / n(s.valuation!.totalShares);
    expect(n((await must({ cmd: "redeem", id })).value!)).toBe(expected);
    s = await read([id]);
    invariants(s, [id], "after a part exit");
    expect(debtOf(s)).toBeGreaterThan(400n * UNIT);
    // The rest cannot leave while the collateral backs the debt.
    const rest = n(s.shares[0]!);
    const all = Number((await must({ cmd: "request", member: 0, shares: rest, minOut: 0n, ttl: 10n * DAY })).value);
    await host.ask({ cmd: "unwind", member: 0, id: all });
    expect(await host.ask({ cmd: "redeem", id: all })).toMatchObject({ ok: false, code: 325 });
    s = await read([all]);
    invariants(s, [all], "blocked by debt");
    // Repay from the wallet with more than is owed: the surplus comes back. Then everything leaves.
    const owedNow = debtOf(s);
    const wallet = n(s.wallets[0]!);
    await must({ cmd: "repay_debt", member: 0, asset: "base", amount: owedNow + 5n * UNIT, fromWallet: true });
    s = await read([all]);
    expect(debtOf(s)).toBe(0n);
    expect(abs(wallet - n(s.wallets[0]!) - owedNow)).toBeLessThanOrEqual(2n);
    await host.ask({ cmd: "unwind", member: 0, id: all });
    s = await read([all]);
    const due = n(s.valuation!.nav);
    expect(n((await must({ cmd: "redeem", id: all })).value!)).toBe(due);
    s = await read([]);
    invariants(s, [], "after the whole exit");
    expect([s.valuation!.totalShares, s.shares[0]]).toEqual(["0", "0"]);
    // What is left is the exit buffer, never a shortfall: positions and cash cover zero debt.
    console.log(`base debt: interest ${debtOf(later) - debtOf(start)} atoms over 4 days; left in the vault after the whole exit ${s.valuation!.nav} atoms`);
    expect(n(s.valuation!.nav)).toBeLessThan(UNIT);
  });

  it("refuses deposits and exits while a second asset is owed, and prices them again once it is repaid", { timeout: 120_000 }, async () => {
    await open("foreign", 0);
    await must({ cmd: "deposit", member: 0, amount: 1_000n * UNIT, minShares: 1n });
    await must({ cmd: "exec", action: "SUPPLY_COLLATERAL", amount: 800n * UNIT });
    const priced = await read([]);
    const id = Number((await must({ cmd: "request", member: 0, shares: 100n * UNIT, minOut: 0n, ttl: 20n * DAY })).value);
    await must({ cmd: "exec", action: "BORROW", amount: 200n * UNIT });
    await must({ cmd: "advance", secs: 4n * DAY });
    let s = await read([id]);
    expect(s.valuation).toBeNull();
    expect(n(s.vaultOther)).toBe(200n * UNIT);
    const interest = owed(s.dOther, s.dRateOther) - 200n * UNIT;
    expect(interest).toBeGreaterThan(0n);
    for (const refused of [{ cmd: "deposit", member: 0, amount: 10n * UNIT, minShares: 1n }, { cmd: "redeem", id }, { cmd: "unwind", member: 0, id }]) {
      expect(await host.ask(refused), refused.cmd).toMatchObject({ ok: false, code: 315 });
    }
    // The borrowed tokens repay the principal; the interest comes from the member's wallet.
    await must({ cmd: "repay_debt", member: 0, asset: "other", amount: 200n * UNIT, fromWallet: false });
    s = await read([id]);
    expect([s.valuation, s.vaultOther]).toEqual([null, "0"]);
    await must({ cmd: "mint", member: 0, asset: "other", amount: interest + 2n * UNIT });
    const wallet = n((await read([])).walletsOther[0]!);
    await must({ cmd: "repay_debt", member: 0, asset: "other", amount: interest + UNIT, fromWallet: true });
    s = await read([id]);
    expect(s.dOther).toBe("0");
    expect(abs(wallet - n(s.walletsOther[0]!) - owed(String(n(s.dOther)), s.dRateOther) - interest)).toBeLessThanOrEqual(2n);
    // Priced again, at the same base positions: the debt never entered the base NAV.
    expect(n(s.valuation!.nav)).toBeGreaterThanOrEqual(n(priced.valuation!.nav));
    const claimNow = (100n * UNIT * n(s.valuation!.nav)) / n(s.valuation!.totalShares);
    expect(n((await must({ cmd: "redeem", id })).value!)).toBe(claimNow);
    const minted = n((await must({ cmd: "deposit", member: 0, amount: 10n * UNIT, minShares: 1n })).value!);
    expect(minted).toBeLessThanOrEqual(10n * UNIT);
    invariants(await read([]), [], "after the second asset is repaid");
    console.log(`second-asset debt: interest ${interest} atoms; NAV unpriced until repaid`);
  });
});
