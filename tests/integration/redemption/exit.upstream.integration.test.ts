/**
 * A withdrawal the pool cannot pay at once, at LOCAL_UPSTREAM: the release vault and real Blend v2 pool WASM in a local
 * host (`../blend-host`), with the product redemption keeper, execution pipeline, server withdrawals route, the web's
 * wording and real Postgres.
 *
 * Not real: the RPC in front of the host, the price oracle, the clock, the third-party borrower and the member's
 * signature (the host is given exactly the authorization a transaction carries and does not verify signatures).
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { vaultPort } from "../../../apps/api/src/adapters/vault.ts";
import { call, createActor, testServer, type Actor } from "../../../apps/api/test/support.ts";
import { usdc } from "../../../apps/web/src/lib/amount.ts";
import { withdrawalView, type WithdrawalView } from "../../../apps/web/src/lib/withdrawals.ts";
import { keypairEnvelopeSigner } from "../../../packages/chain-stellar/src/index.ts";
import { invocationXdr } from "../../../packages/chain-stellar/test/fixtures.ts";
import { GROUP_WASM_PINS } from "../../../packages/ledger/src/index.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { addUnwindConsent, createKeeper, unwindInvocation } from "../../../packages/redemption/src/index.ts";
import { redemptionListSchema, type Redemption } from "../../../packages/schemas/src/index.ts";
import { Address, Keypair, nativeToScVal, xdr } from "../blend-host/deps.ts";
import { available, BlendHost, UNIT, type Info, type State } from "../blend-host/host.ts";

const DAY = 86_400;
const amount = (v: string | null | undefined) => BigInt(v ?? "0");

describe.skipIf(!available)("insufficient liquidity on the release vault and real Blend pool", () => {
  let db: Awaited<ReturnType<typeof temporaryDatabase>>;
  let host: BlendHost;

  beforeAll(async () => { db = await temporaryDatabase(); host = new BlendHost(); }, 120_000);
  afterAll(async () => { host?.stop(); await db?.drop(); });

  it("shows an estimate, keeps the reserved claim, retries, and pays what the vault then says", { timeout: 600_000 }, async () => {
    const info: Info = await host.world({ members: 2, debt: null, minLiquidBps: 0, maxExposureBps: 10_000, time: Math.floor(Date.now() / 1000) });
    expect(info.wasm).toMatchObject({ mandate: GROUP_WASM_PINS.mandate, authority: GROUP_WASM_PINS.authority, vault: GROUP_WASM_PINS.vault });
    console.log(`wasm ${JSON.stringify(info.wasm)}`);
    const must = async (request: Record<string, unknown>) => {
      const r = await host.ask(request);
      expect(r, `${String(request.cmd)} ${String(request.action ?? "")}`).toMatchObject({ ok: true });
      return r;
    };
    // 600 and 400 USDC in; 800 lent to Blend; a third party borrows about 95% of it.
    await must({ cmd: "deposit", member: 0, amount: 600n * UNIT, minShares: 1n });
    await must({ cmd: "deposit", member: 1, amount: 400n * UNIT, minShares: 1n });
    await must({ cmd: "exec", action: "SUPPLY", amount: 500n * UNIT });
    await must({ cmd: "exec", action: "SUPPLY_COLLATERAL", amount: 300n * UNIT });
    await must({ cmd: "third", who: "borrower", type: 2, asset: "other", amount: 10_000n * UNIT });
    await must({ cmd: "third", who: "borrower", type: 4, asset: "base", amount: (800n * UNIT * 949n) / 1000n });
    await must({ cmd: "advance", secs: 3 * DAY + 1234 });

    // The group as the server and the keeper know it.
    const groupId = randomUUID();
    const actors: Actor[] = [];
    for (const [n, account] of info.members.entries()) actors.push(await createActor(db.pool, `member ${n}`, account));
    await db.pool.query("INSERT INTO groups (id, chain_group_id, name, created_by, vault, mandate, authority) VALUES ($1,$2,'LOCAL group',$3,$4,$5,$6)",
      [groupId, "22".repeat(32), actors[0]!.id, info.vault, info.mandate, info.authority]);
    for (const [n, a] of actors.entries()) await db.pool.query("INSERT INTO memberships (group_id, user_id, role, status) VALUES ($1,$2,$3,'ACTIVE')", [groupId, a.id, n ? "MEMBER" : "CREATOR"]);
    await db.pool.query("INSERT INTO group_contracts (group_id, founders, asset, mandate, authority, vault) VALUES ($1,$2,$3,$4,$5,$6)",
      [groupId, info.members, info.asset, info.mandate, info.authority, info.vault]);

    const chain = host.chain();
    const vault = vaultPort({ pool: db.pool, client: chain.client, pins: GROUP_WASM_PINS });
    const app = await testServer(db.pool, { ports: { vault } as never });
    const keeper = createKeeper({ pool: db.pool, client: chain.client, signer: keypairEnvelopeSigner(Keypair.random()), pins: GROUP_WASM_PINS,
      maxFeeStroops: 10_000_000n, poll: { attempts: 2, intervalMs: 1 } });

    /** What member `n` is shown: the server's route, then the web's words for it. */
    const shown = async (n: number, label: string) => {
      const response = await call(app, actors[n]!, "GET", `/v1/groups/${groupId}/redemptions`);
      expect(response.statusCode, response.body).toBe(200);
      const mine = redemptionListSchema.parse(response.json()).redemptions.find((r) => r.mine)!;
      const now = (await host.state()).now;
      const words = withdrawalView(mine, now * 1000);
      console.log(`[${label}] member ${n}: ${mine.state} ${mine.reason ?? ""} estimate=${mine.estimatedAtoms} setAside=${mine.setAsideAtoms} paid=${mine.payoutAtoms} | "${words.label}: ${words.amount}"`);
      return { ...mine, words };
    };
    /** floor(shares * NAV / total shares) from the vault's own view, not from the keeper. */
    const claimNow = async (shares: bigint) => {
      const v = (await host.state()).valuation!;
      return (shares * BigInt(v.nav)) / BigInt(v.totalShares);
    };
    const estimateMatches = async (m: Redemption & { words: WithdrawalView }, shares: bigint) => {
      const independent = await claimNow(shares);
      // The keeper read it at the same ledger or one send (5 s) before.
      expect(independent - amount(m.estimatedAtoms)).toBeGreaterThanOrEqual(0n);
      expect(independent - amount(m.estimatedAtoms)).toBeLessThan(1_000n);
      expect(m.words.amount).toBe(`About ${usdc(m.estimatedAtoms!)}, an estimate until paid`);
    };
    let consents = 0n;
    /** The server says which call the member is asked to sign; the signature itself is a placeholder. */
    const allow = async (n: number, requestId: string) => {
      const asked = await vault.unwindRequest(actors[n]!.id, groupId, requestId);
      const poolArg = asked.invocation.args.find((a) => a.name === "pool")!.value;
      expect(poolArg).toBe(info.pool);
      const account = info.members[n]!;
      const entry = new xdr.SorobanAuthorizationEntry({
        credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
          address: Address.fromString(account).toScAddress(), nonce: ++consents, signatureExpirationLedger: 3_000_000, signature: nativeToScVal("LOCAL placeholder"),
        })),
        rootInvocation: invocationXdr(unwindInvocation(info.vault, account, BigInt(requestId), poolArg)),
      }).toXdr("base64");
      await addUnwindConsent(db.pool, { vault: info.vault, requestId: BigInt(requestId), pool: poolArg, authEntry: entry });
    };
    const chainState = () => host.state([1, 2]);
    const reserved = (s: State, id: number) => BigInt(s.requests.find((r) => r.id === id)?.earmarked ?? "0");

    const A = 600n * UNIT;
    await must({ cmd: "request", member: 0, shares: A, minOut: 0n, ttl: 20 * DAY });

    // 1. Queued: an estimate, a shortfall, nothing moved.
    expect((await keeper.tick(groupId)).sent).toEqual([]);
    const first = await shown(0, "queued");
    expect(first).toMatchObject({ state: "OPEN", reason: "MEMBER_SIGNATURE_NEEDED", payoutAtoms: null, setAsideAtoms: "0", words: { canAllow: true } });
    await estimateMatches(first, A);
    let s = await chainState();
    expect([s.shares[0], s.locked[0], s.wallets[0]]).toEqual([String(A), String(A), String(1_000_000n * UNIT - A)]);
    const short = (await db.pool.query<{ shortfall_atoms: string }>("SELECT shortfall_atoms FROM redemption_requests WHERE request_id = 1")).rows[0]!;
    expect(amount(first.estimatedAtoms) - BigInt(s.valuation!.idle) - BigInt(short.shortfall_atoms)).toBeLessThan(1_000n);

    // 2. Partial route: the pool pays what it can, which is set aside for this request.
    await allow(0, "1");
    const partial = (await keeper.tick(groupId)).sent;
    expect(partial.map((r) => r.state)).toEqual(["RECONCILED"]);
    const second = await shown(0, "partial");
    s = await chainState();
    const held = reserved(s, 1);
    expect(held).toBeGreaterThan(0n);
    // Part of the claim only: all free cash, the set-aside part included, is still less than the claim.
    expect(BigInt(s.valuation!.idle)).toBeLessThan(amount(second.estimatedAtoms));
    expect(second).toMatchObject({ state: "OPEN", reason: "MEMBER_SIGNATURE_NEEDED", setAsideAtoms: String(held), payoutAtoms: null, words: { canAllow: true } });
    expect([s.shares[0], s.locked[0]]).toEqual([String(A), String(A)]);
    await estimateMatches(second, A);

    // 3. A later request cannot take what was set aside. It queues behind with its own estimate.
    const B = 250n * UNIT;
    await must({ cmd: "request", member: 1, shares: B, minOut: 0n, ttl: 20 * DAY });
    expect((await keeper.tick(groupId)).sent).toEqual([]);
    const behind = await shown(1, "behind");
    expect(behind).toMatchObject({ state: "OPEN", payoutAtoms: null, setAsideAtoms: "0" });
    await estimateMatches(behind, B);
    s = await chainState();
    expect(reserved(s, 1)).toBe(held);
    expect(await host.ask({ cmd: "redeem", id: 2 })).toMatchObject({ ok: false, code: 325 });
    expect(reserved(await chainState(), 1)).toBe(held);

    // 4. Days pass. Nothing is sent without a new signature; the estimate follows the vault.
    await must({ cmd: "advance", secs: 5 * DAY });
    const sent = chain.sends.length;
    expect((await keeper.tick(groupId)).sent).toEqual([]);
    expect(chain.sends.length).toBe(sent);
    const later = await shown(0, "five days later");
    await estimateMatches(later, A);
    expect(amount(later.estimatedAtoms)).toBeGreaterThan(amount(first.estimatedAtoms));
    expect(later.setAsideAtoms).toBe(String(held));

    // 5. Most of the liquidity returns (some stays borrowed, so interest goes on). The member signs two days after
    //    the last estimate was read, and the retry unwinds the rest and pays.
    await must({ cmd: "third", who: "borrower", type: 5, asset: "base", amount: 700n * UNIT });
    expect((await keeper.tick(groupId)).sent).toEqual([]);
    const last = await shown(0, "liquidity back, before the signature");
    await estimateMatches(last, A);
    await must({ cmd: "advance", secs: 2 * DAY });
    const wallet = BigInt((await chainState()).wallets[0]!);
    await allow(0, "1");
    const paid = (await keeper.tick(groupId)).sent;
    expect(paid.map((r) => r.state)).toEqual(["RECONCILED", "RECONCILED"]);
    const done = await shown(0, "paid");
    expect(done).toMatchObject({ state: "PAID", words: { label: "Paid" } });
    const payout = amount(done.payoutAtoms);
    s = await chainState();
    expect(BigInt(s.wallets[0]!) - wallet).toBe(payout);
    expect([s.shares[0], s.locked[0], s.shares[1], s.requests.find((r) => r.id === 1)]).toEqual(["0", "0", String(400n * UNIT), undefined]);
    // The price per share is what it was for those who stayed: what was paid is the claim at the paying ledger.
    const stayed = await claimNow(A);
    expect(stayed - payout).toBeGreaterThanOrEqual(0n);
    expect(stayed - payout).toBeLessThan(100n);
    // Never less than what was shown here, and more by the interest of the two days since: the screen says "about".
    expect(payout).toBeGreaterThan(amount(last.estimatedAtoms));
    expect((payout - amount(last.estimatedAtoms)) * 10_000n / amount(last.estimatedAtoms)).toBeLessThan(200n);
    // What the keeper itself stored in the tick that paid is the figure that was paid, to rounding.
    expect(payout - amount(done.estimatedAtoms)).toBeGreaterThanOrEqual(0n);
    expect(payout - amount(done.estimatedAtoms)).toBeLessThan(1_000n);
    const compare = (label: string, e: string | null) => console.log(`estimate ${label}: ${e} atoms; paid ${payout} atoms; paid - estimate = ${payout - amount(e)} atoms (${Number((payout - amount(e)) * 1_000_000n / amount(e)) / 100} bps)`);
    compare("when queued", first.estimatedAtoms);
    compare("after the partial unwind", second.estimatedAtoms);
    compare("last shown, two days before paying", last.estimatedAtoms);
    compare("stored by the paying tick", done.estimatedAtoms);

    // 6. The later request is served the same way.
    let other = await shown(1, "after the first was paid");
    if (other.state === "OPEN") {
      if (other.reason === "MEMBER_SIGNATURE_NEEDED") await allow(1, "2");
      await keeper.tick(groupId);
      const before = other;
      other = await shown(1, "paid");
      expect(amount(other.payoutAtoms) - amount(before.estimatedAtoms)).toBeGreaterThanOrEqual(0n);
      expect(amount(other.payoutAtoms) - amount(before.estimatedAtoms)).toBeLessThan(1_000n);
    }
    expect(other).toMatchObject({ state: "PAID" });
    s = await chainState();
    expect(s.conserved).toEqual([true, true]);
    console.log(`sends: ${chain.sends.map((c) => `${c.fn}:${c.ok ? "ok" : c.code}`).join(" ")}`);
    await app.close();
  });
});
