/** LOCAL_UNIT: the keeper against a real local Postgres and the labelled fixture vault in ./fixture-vault.ts. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPool } from "../../ledger/src/index.ts";
import { keypairEnvelopeSigner, type Checkpoint } from "../../chain-stellar/src/index.ts";
import { GROUP_WASM_PINS } from "../../ledger/src/index.ts";
import { addUnwindConsent, createKeeper, listRedemptions, type Action, type KeeperDeps } from "../src/index.ts";
import { account, fixtureGroup, usdc, workerKey } from "./fixture-vault.ts";

let f: Awaited<ReturnType<typeof fixtureGroup>>;
const one = account("one"), two = account("two");

beforeEach(async () => {
  f = await fixtureGroup();
  f.chain.deposit(one, usdc(100));
  f.chain.deposit(two, usdc(200));
});
afterEach(async () => { await f.drop(); });

const keeper = (over: Partial<KeeperDeps> = {}) => createKeeper({
  pool: f.pool, client: f.chain.client(), signer: keypairEnvelopeSigner(workerKey()), pins: GROUP_WASM_PINS, maxFeeStroops: 10_000_000n,
  retryAfterSeconds: 0, poll: { attempts: 2, intervalMs: 1 }, ...over,
});
const tick = (over: Partial<KeeperDeps> = {}) => keeper(over).tick(f.groupId);
const rows = () => listRedemptions(f.pool, f.groupId);
const sign = (member: string, id: bigint) => addUnwindConsent(f.pool, { vault: f.chain.vault, requestId: id, pool: f.chain.pool, authEntry: f.chain.consent(member, id) });
const crashAt = (point: Checkpoint, kind: Action["kind"]) => ({
  checkpoint: (p: Checkpoint, k: Action["kind"]) => { if (p === point && k === kind) throw new Error("FIXTURE crash"); },
});

describe("redemption keeper (LOCAL_UNIT, fixture chain)", () => {
  it("pays a request from free cash once and leaves the other member's ownership alone", async () => {
    const id = f.chain.request(one, usdc(40));
    await tick();
    await tick();
    expect(f.chain.sent).toEqual(["execute_redeem"]);
    expect(f.chain.state.wallet[one]).toBe(usdc(40));
    expect(f.chain.state.shares).toEqual({ [one]: usdc(60), [two]: usdc(200) });
    expect(await rows()).toMatchObject([{ requestId: String(id), state: "PAID", payoutAtoms: String(usdc(40)), reason: null }]);
  });

  it("waits for the member's signature when cash is short, then unwinds the exact shortfall and pays", async () => {
    f.chain.supply(usdc(280));
    const id = f.chain.request(one, usdc(100));
    const waiting = await tick();
    expect(f.chain.sent).toEqual([]);
    expect(waiting.waiting[0]).toMatchObject({ reason: "MEMBER_SIGNATURE_NEEDED", shortfall: usdc(80), pool: f.chain.pool });
    expect(await rows()).toMatchObject([{ state: "OPEN", reason: "MEMBER_SIGNATURE_NEEDED", estimatedAtoms: String(usdc(100)), shortfallAtoms: String(usdc(80)) }]);

    await sign(one, id);
    await tick();
    expect(f.chain.sent).toEqual(["unwind_for_exit", "execute_redeem"]);
    expect(f.chain.state.pools[f.chain.pool]!.position).toBe(usdc(200));
    expect(f.chain.state.idle).toBe(0n);
    expect(await rows()).toMatchObject([{ state: "PAID", payoutAtoms: String(usdc(100)) }]);
  });

  it("refuses a signature that is not this member's exact unwind", async () => {
    f.chain.supply(usdc(280));
    const id = f.chain.request(one, usdc(100));
    await tick();
    for (const authEntry of [f.chain.consent(two, id), f.chain.consent(one, id + 1n), f.chain.consent(one, id, account("other pool"))]) {
      await expect(addUnwindConsent(f.pool, { vault: f.chain.vault, requestId: id, pool: f.chain.pool, authEntry })).rejects.toThrow("AUTH_MISMATCH");
    }
  });

  it("finishes after a crash between the unwind and the payment, paying once", async () => {
    f.chain.supply(usdc(280));
    const id = f.chain.request(one, usdc(100));
    await tick();
    await sign(one, id);
    await expect(tick(crashAt("after_confirm", "unwind"))).rejects.toThrow("FIXTURE crash");
    expect(f.chain.sent).toEqual(["unwind_for_exit"]);
    expect(f.chain.state.requests[String(id)]!.earmarked).toBe(usdc(80));
    await tick();
    await tick();
    expect(f.chain.sent).toEqual(["unwind_for_exit", "execute_redeem"]);
    expect(f.chain.state.wallet[one]).toBe(usdc(100));
  });

  it.each(["before_sign", "after_persist", "after_send"] as const)("pays once when the process dies %s", async (point) => {
    f.chain.request(one, usdc(40));
    await expect(tick(crashAt(point, "pay"))).rejects.toThrow("FIXTURE crash");
    // Signed bytes that were never sent hold the request until their time bound passes.
    if (point === "after_persist") {
      await tick();
      expect(f.chain.sent).toEqual([]);
      f.chain.now += 200;
    }
    await tick();
    await tick();
    expect(f.chain.sent).toEqual(["execute_redeem"]);
    expect(f.chain.state.wallet[one]).toBe(usdc(40));
    expect(await rows()).toMatchObject([{ state: "PAID", payoutAtoms: String(usdc(40)) }]);
  });

  it("looks a payment with a lost reply up by hash and never sends it again", async () => {
    f.chain.request(one, usdc(40));
    f.chain.send = "LOSE_RESPONSE";
    await tick();
    await tick();
    expect(f.chain.sent).toEqual(["execute_redeem"]);
    expect((await f.pool.query("SELECT state FROM executions")).rows).toEqual([{ state: "RECONCILED" }]);
    expect(await rows()).toMatchObject([{ state: "PAID" }]);
  });

  it("two workers cannot pay twice", async () => {
    f.chain.request(one, usdc(40));
    // A different connection string, so only the database lock serializes them.
    const second = createPool(`${f.url}?application_name=second-worker`);
    try {
      await Promise.all([tick(), tick({ pool: second })]);
    } finally {
      await second.end();
    }
    expect(f.chain.sent).toEqual(["execute_redeem"]);
    expect(f.chain.state.wallet[one]).toBe(usdc(40));
    expect((await f.pool.query("SELECT count(*)::int AS n FROM executions")).rows[0]).toEqual({ n: 1 });
  });

  it("two members leaving at once: the signed earlier exit keeps the free cash it counts on", async () => {
    f.chain.supply(usdc(250));
    const first = f.chain.request(one, usdc(100));
    const second = f.chain.request(two, usdc(40));
    const before = await tick();
    // 50 idle: the first cannot be paid and has no signature yet, so the second is paid; `waiting` is what is left.
    expect(before.waiting.map((s) => s.reason)).toEqual(["MEMBER_SIGNATURE_NEEDED"]);
    expect(f.chain.state.wallet[two]).toBe(usdc(40));

    const third = f.chain.request(two, usdc(10));
    await sign(one, first);
    await tick();
    expect(f.chain.state.wallet[one]).toBe(usdc(100));
    expect(f.chain.state.wallet[two]).toBe(usdc(40));
    expect((await rows()).map((r) => [r.requestId, r.state, r.reason])).toEqual([
      [String(first), "PAID", null], [String(second), "PAID", null], [String(third), "OPEN", "MEMBER_SIGNATURE_NEEDED"]]);
    await sign(two, third);
    await tick();
    expect(f.chain.state.wallet[two]).toBe(usdc(50));
  });

  it("collects cash in parts while the pool is short of it, keeping the request and its estimate visible", async () => {
    f.chain.supply(usdc(300));
    f.chain.state.pools[f.chain.pool]!.cash = usdc(30);
    const id = f.chain.request(one, usdc(100));
    await tick();
    await sign(one, id);
    await tick();
    expect(f.chain.sent).toEqual(["unwind_for_exit"]);
    expect(await rows()).toMatchObject([{ state: "OPEN", reason: "POOL_ILLIQUID", earmarkedAtoms: String(usdc(30)), shortfallAtoms: String(usdc(70)), estimatedAtoms: String(usdc(100)) }]);
    f.chain.state.pools[f.chain.pool]!.cash = usdc(500);
    await tick();
    expect((await rows())[0]!.reason).toBe("MEMBER_SIGNATURE_NEEDED");
    await sign(one, id);
    await tick();
    expect(f.chain.sent).toEqual(["unwind_for_exit", "unwind_for_exit", "execute_redeem"]);
    expect(f.chain.state.wallet[one]).toBe(usdc(100));
  });

  it("cancels an expired request, which unlocks the shares and frees the earmark", async () => {
    f.chain.supply(usdc(300));
    f.chain.state.pools[f.chain.pool]!.cash = usdc(30);
    const id = f.chain.request(one, usdc(100), 1n, 600);
    await tick();
    await sign(one, id);
    await tick();
    f.chain.now += 601;
    await tick();
    expect(f.chain.sent).toEqual(["unwind_for_exit", "cancel_redeem"]);
    expect(f.chain.state.locked[one]).toBe(0n);
    expect(f.chain.state.requests).toEqual({});
    expect(await rows()).toMatchObject([{ state: "CANCELLED", payoutAtoms: null }]);
  });

  it("keeps a request below its minimum waiting and sends nothing", async () => {
    f.chain.request(one, usdc(40), usdc(41));
    await tick();
    expect(f.chain.sent).toEqual([]);
    expect(await rows()).toMatchObject([{ state: "OPEN", reason: "BELOW_MIN_OUT", estimatedAtoms: String(usdc(40)) }]);
  });

  it("does not close an open request because a lagging node has not seen it yet", async () => {
    const behind = structuredClone(f.chain.state);
    const id = f.chain.request(one, usdc(40), usdc(41)); // waits: below its minimum
    await tick();
    const current = f.chain.state;
    f.chain.state = behind;
    f.chain.ledger -= 50;
    f.chain.now -= 300;
    await tick();
    f.chain.state = current;
    f.chain.ledger += 50;
    f.chain.now += 300;
    await tick();
    expect(await rows()).toMatchObject([{ requestId: String(id), state: "OPEN", reason: "BELOW_MIN_OUT" }]);
  });

  // Describes the contract as it is, not as it should be: see the finding in the hand-off.
  it("needs a second signature when the share price rises between the unwind and the payment", async () => {
    f.chain.supply(usdc(300));
    const id = f.chain.request(one, usdc(100));
    await tick();
    await sign(one, id);
    await expect(tick(crashAt("after_confirm", "unwind"))).rejects.toThrow("FIXTURE crash");
    f.chain.state.pools[f.chain.pool]!.position += 300n; // one ledger of yield
    await tick();
    expect(f.chain.sent).toEqual(["unwind_for_exit"]);
    expect(await rows()).toMatchObject([{ state: "OPEN", reason: "MEMBER_SIGNATURE_NEEDED", shortfallAtoms: "100" }]);
  });
});

describe("selling what a venue holds for a withdrawal (LOCAL_UNIT, fixture chain and venue)", () => {
  const signSale = (member: string, id: bigint) =>
    addUnwindConsent(f.pool, { vault: f.chain.vault, requestId: id, pool: f.chain.venue, authEntry: f.chain.consent(member, id, f.chain.venue) });
  const claimOf = (member: string) => (f.chain.state.shares[member]! * f.chain.nav()) / f.chain.state.totalShares;

  it("asks for a signature to sell, then sells and pays, and the price difference falls on every share", async () => {
    // 300 in the group, 250 of it in the token; a sale fetches 1% less than the token is worth.
    f.chain.buy(usdc(250), { fillBps: 9_900n });
    const id = f.chain.request(one, usdc(100));
    const before = claimOf(two);
    const waiting = await tick();
    expect(f.chain.sent).toEqual([]);
    expect(waiting.waiting[0]).toMatchObject({ reason: "SALE_SIGNATURE_NEEDED", pool: f.chain.venue, shortfall: usdc(50) });

    await signSale(one, id);
    await tick();
    expect(f.chain.sent).toEqual(["unwind_for_exit", "execute_redeem"]);
    const paid = f.chain.state.wallet[one]!;
    expect(paid).toBeLessThan(usdc(100));
    expect(paid).toBeGreaterThan(usdc(99.5));
    // The other member bears their part of the difference.
    expect(claimOf(two)).toBeLessThan(before);
    expect(await rows()).toMatchObject([{ state: "PAID", payoutAtoms: String(paid) }]);
  });

  it("asks again when the venue can only sell part now, and ends paid", async () => {
    f.chain.buy(usdc(280), { maxExit: usdc(30) });
    const id = f.chain.request(one, usdc(100));
    await tick();
    await signSale(one, id);
    await tick();
    expect(f.chain.sent).toEqual(["unwind_for_exit"]);
    // The venue can sell no more for now: no signature is asked for a sale that cannot happen.
    expect(await rows()).toMatchObject([{ state: "OPEN", reason: "SALE_UNAVAILABLE", unwindPool: null, earmarkedAtoms: String(usdc(30)) }]);

    f.chain.sold.maxExit = 1n << 100n;
    await tick();
    expect(await rows()).toMatchObject([{ reason: "SALE_SIGNATURE_NEEDED", unwindPool: f.chain.venue }]);
    expect(f.chain.sent).toEqual(["unwind_for_exit"]);
    await signSale(one, id);
    await tick();
    expect(f.chain.sent).toEqual(["unwind_for_exit", "unwind_for_exit", "execute_redeem"]);
    expect(f.chain.state.wallet[one]).toBe(usdc(100));
  });

  it("does not know what an unreadable venue can sell, and says so instead of saying nothing", async () => {
    f.chain.buy(usdc(280), { unreadable: true });
    f.chain.request(one, usdc(100));
    expect((await tick()).waiting[0]).toMatchObject({ reason: "SALE_UNKNOWN", pool: null });
    expect(f.chain.sent).toEqual([]);
  });

  it("asks for lending before selling a token, and sells only for what lending cannot give", async () => {
    f.chain.supply(usdc(100));
    f.chain.buy(usdc(190));
    const id = f.chain.request(one, usdc(100));
    expect((await tick()).waiting[0]).toMatchObject({ reason: "MEMBER_SIGNATURE_NEEDED", pool: f.chain.pool });
    // A permission to sell does not replace it while lending can cover the whole amount.
    await signSale(one, id);
    expect((await tick()).waiting[0]).toMatchObject({ reason: "MEMBER_SIGNATURE_NEEDED", pool: f.chain.pool });
    expect(f.chain.sent).toEqual([]);
    await sign(one, id);
    await tick();
    expect(f.chain.sent).toEqual(["unwind_for_exit", "execute_redeem"]);
    expect(f.chain.sold.held).toBe(usdc(190));
    expect(f.chain.state.wallet[one]).toBe(usdc(100));
  });

  it("never sends a sale twice when its reply is lost", async () => {
    f.chain.buy(usdc(250));
    const id = f.chain.request(one, usdc(100));
    await tick();
    await signSale(one, id);
    f.chain.send = "LOSE_RESPONSE";
    await tick();
    await tick();
    expect(f.chain.sent).toEqual(["unwind_for_exit", "execute_redeem"]);
    expect(f.chain.state.wallet[one]).toBe(usdc(100));
  });

  it("refuses a sale signature from another member or for another venue", async () => {
    f.chain.buy(usdc(250));
    const id = f.chain.request(one, usdc(100));
    await tick();
    for (const authEntry of [f.chain.consent(two, id, f.chain.venue), f.chain.consent(one, id, account("other venue"))]) {
      await expect(addUnwindConsent(f.pool, { vault: f.chain.vault, requestId: id, pool: f.chain.venue, authEntry })).rejects.toThrow("AUTH_MISMATCH");
    }
  });
});

