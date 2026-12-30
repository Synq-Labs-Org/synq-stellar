/** The follower and the store over a real database and a FIXTURE chain. Nothing here reads a pair flag. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ARRIVAL_PAIRS } from "@sync-stellar/plugin-cctp";
import { createArrivalWorld, hex32, UNIT, type ArrivalWorld } from "./world.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let t: ArrivalWorld;
beforeAll(async () => { t = await createArrivalWorld(); });
afterAll(async () => { await t.close(); });

type Issued = Awaited<ReturnType<ArrivalWorld["issued"]>>;
const tx = (burn: { tx: string }) => burn.tx.slice(2);
const balance = (holder: string) => t.world.balances.get(holder) ?? 0n;
const credits = async (claimId: string) => (await t.db.pool.query("SELECT 1 FROM bridge_credits WHERE claim_id = $1", [claimId])).rowCount;
const effectsSince = (from: number) => t.world.effects.slice(from);
async function named(a: Issued) {
  const burn = a.burn();
  await t.store.recordSourceTx(a.intent.id, burn.tx);
  return burn;
}
/** Runs a fresh worker until it has nothing left, moving the clock to the deadline when that is all it waits for. */
async function drive(id: string, passes = 6) {
  for (let i = 0; i < passes; i++) await t.follower().advance(id);
}

describe("an arrival already begun, with every pair flag off", () => {
  it("is off by default and is still followed to one credit", async () => {
    expect(ARRIVAL_PAIRS.every((p) => p.status !== "ENABLED" as string)).toBe(true);
    const a = await t.issued();
    const from = t.world.effects.length;
    const burn = await named(a);
    await drive(a.intent.id);
    expect(effectsSince(from)).toEqual(["mint", "finalize"]);
    expect([balance(a.payee), balance(a.address), balance(a.own)]).toEqual([UNIT, 0n, 0n]);
    expect(await credits(a.intent.claimId)).toBe(1);
    expect((await t.store.sources(a.intent.id))[0]).toMatchObject({ state: "MINTED", sourceTx: tx(burn), destinationTx: t.world.nonces.get(burn.nonce) });
    expect((await t.store.due(1000, t.world.time + 10_000_000)).includes(a.intent.id)).toBe(false);
  });

  it("picks up a mint and a finalize that strangers sent", async () => {
    const a = await t.issued();
    const burn = await named(a);
    t.world.mint(burn.message);
    t.world.finalize(a.address);
    const from = t.world.effects.length;
    await drive(a.intent.id);
    expect(effectsSince(from)).toEqual([]);
    expect(await credits(a.intent.claimId)).toBe(1);
    expect(balance(a.payee)).toBe(UNIT);
  });

  it("tries a refused mint and a refused finalize again under new keys", async () => {
    const a = await t.issued();
    await named(a);
    t.world.refuseNext = "CCTP_MINT";
    await drive(a.intent.id, 1);
    expect((await t.store.sources(a.intent.id))[0]).toMatchObject({ state: "CLAIMED", mintAttempts: 1 });
    t.world.refuseNext = "RECEIVER_FINALIZE";
    await drive(a.intent.id);
    expect((await t.store.byId(a.intent.id))!.finalizeAttempts).toBe(1);
    expect(await credits(a.intent.claimId)).toBe(1);
    expect(balance(a.payee)).toBe(UNIT);
  });
});

describe("a crash at any step", () => {
  /** Every call to the chain or the store is a point the process can die at, before it happens or just after. */
  function crashing(at: number, after: boolean) {
    let calls = 0;
    let dead = false;
    const wrap = <T extends object>(target: T): T => new Proxy(target, {
      get(object, key) {
        const value = Reflect.get(object, key) as unknown;
        if (typeof value !== "function") return value;
        if (key === "now") return value.bind(object);
        return async (...args: unknown[]) => {
          if (dead) throw new Error("CRASHED");
          const mine = ++calls === at;
          if (mine && !after) { dead = true; throw new Error("CRASHED"); }
          const result = await value.apply(object, args);
          if (mine) { dead = true; throw new Error("CRASHED"); }
          return result;
        };
      },
    });
    return { wrap, died: () => dead };
  }

  async function atEveryStep(prepare: () => Promise<Issued>, check: (a: Issued, effects: string[]) => Promise<void>) {
    const { createArrivalFollower } = await import("@sync-stellar/funding");
    let points = 0;
    for (const after of [false, true]) {
      for (let at = 1; ; at++) {
        const a = await prepare();
        const from = t.world.effects.length;
        const fault = crashing(at, after);
        const dying = createArrivalFollower({ store: fault.wrap(t.newStore()), chain: fault.wrap(t.world), source: t.source, attestations: t.source.attestations });
        await dying.advance(a.intent.id).catch(() => {});
        await dying.advance(a.intent.id).catch(() => {});
        await drive(a.intent.id, 4);
        await check(a, effectsSince(from)).catch((error: Error) => { throw new Error(`crash ${after ? "after" : "before"} call ${at}: ${error.message}`); });
        if (!fault.died()) break;
        points++;
      }
    }
    return points;
  }

  it("on the way to the recipient ends in one mint, one payment and one credit", async () => {
    const points = await atEveryStep(async () => {
      const a = await t.issued();
      await named(a);
      return a;
    }, async (a, effects) => {
      expect(effects).toEqual(["mint", "finalize"]);
      expect([balance(a.payee), balance(a.address)]).toEqual([UNIT, 0n]);
      expect(await credits(a.intent.claimId)).toBe(1);
    });
    expect(points).toBeGreaterThan(40);
  }, 300_000);

  it("on the way back from a voided invoice ends in one mint and one recovery, recorded", async () => {
    const points = await atEveryStep(async () => {
      const a = await t.issued();
      await named(a);
      t.statuses.set(a.claimRef, { claimable: false, reason: "INVOICE_VOID" });
      // Past the deadline, when the money can move back.
      t.world.time += 4000;
      return a;
    }, async (a, effects) => {
      expect(effects).toEqual(["mint", "recover"]);
      expect([balance(a.payee), balance(a.address), balance(a.own)]).toEqual([0n, 0n, UNIT]);
      expect(await credits(a.intent.claimId)).toBe(0);
      expect(await t.store.recoveries(a.intent.id)).toHaveLength(1);
    });
    expect(points).toBeGreaterThan(30);
  }, 300_000);
});

describe("two workers", () => {
  it("running over the same arrivals at once credit each once", async () => {
    const arrivals = [];
    for (let i = 0; i < 4; i++) {
      const a = await t.issued();
      await named(a);
      arrivals.push(a);
    }
    const from = t.world.effects.length;
    const first = t.follower(), second = t.follower();
    for (let pass = 0; pass < 4; pass++) {
      await Promise.all(arrivals.flatMap((a) => [first.advance(a.intent.id), second.advance(a.intent.id)]));
    }
    expect(effectsSince(from).sort()).toEqual([...Array(4).fill("finalize"), ...Array(4).fill("mint")]);
    for (const a of arrivals) {
      expect(await credits(a.intent.claimId)).toBe(1);
      expect([balance(a.payee), balance(a.address), balance(a.own)]).toEqual([UNIT, 0n, 0n]);
      expect(await t.store.recoveries(a.intent.id)).toEqual([]);
    }
  });
});

describe("messages that are late, repeated or not expected", () => {
  it("a voided invoice waits for the deadline and pays only the recovery address", async () => {
    const a = await t.issued();
    await named(a);
    t.statuses.set(a.claimRef, { claimable: false, reason: "INVOICE_VOID" });
    const from = t.world.effects.length;
    await drive(a.intent.id);
    expect(effectsSince(from)).toEqual(["mint"]);
    expect((await t.store.claims(a.intent.id))[0]).toMatchObject({ state: "RECOVERY_REQUIRED", recovery: a.own });
    t.world.time += 4000;
    await drive(a.intent.id);
    expect(effectsSince(from)).toEqual(["mint", "recover"]);
    expect([balance(a.payee), balance(a.own), await credits(a.intent.claimId)]).toEqual([0n, UNIT, 0]);
  });

  it("says so when a stranger pays a merchant whose invoice was voided, and never credits it", async () => {
    const a = await t.issued();
    await named(a);
    t.statuses.set(a.claimRef, { claimable: false, reason: "INVOICE_VOID" });
    await drive(a.intent.id);
    // finalize() is permissionless: the contract cannot know the invoice was voided.
    expect(t.world.finalize(a.address)).toBe(true);
    await drive(a.intent.id);
    expect((await t.store.byId(a.intent.id))!.note).toBe("PAID_WITHOUT_CLAIM");
    expect(await credits(a.intent.claimId)).toBe(0);
  });

  it("a second burn for the same claim goes back and the first credit stands", async () => {
    const a = await t.issued();
    await named(a);
    await drive(a.intent.id);
    const from = t.world.effects.length;
    await named(a);
    await drive(a.intent.id);
    expect(effectsSince(from)).toEqual(["mint", "recover"]);
    expect([balance(a.payee), balance(a.own), await credits(a.intent.claimId)]).toEqual([UNIT, UNIT, 1]);
    expect((await t.store.claims(a.intent.id)).map((c) => c.state).sort()).toEqual(["CREDITED", "RECOVERY_REQUIRED"]);
  });

  it("two members paying one invoice: one is credited, the other gets theirs back", async () => {
    const a = await t.issued();
    const b = await t.issued("INVOICE", a);
    await named(a);
    await named(b);
    await Promise.all([t.follower().advance(a.intent.id), t.follower().advance(b.intent.id)]);
    await drive(a.intent.id);
    await drive(b.intent.id);
    expect(await credits(a.intent.claimId)).toBe(1);
    t.world.time += 4000;
    await drive(a.intent.id);
    await drive(b.intent.id);
    // Whichever was claimed first paid the merchant; the other receiver went back to its own payer.
    expect([balance(a.payee), balance(a.own) + balance(b.own)]).toEqual([UNIT, UNIT]);
    expect([balance(a.address), balance(b.address)]).toEqual([0n, 0n]);
  });

  it("gives back every further deposit, each with a send of its own", async () => {
    const a = await t.issued();
    await named(a);
    t.statuses.set(a.claimRef, { claimable: false, reason: "INVOICE_VOID" });
    t.world.time += 4000;
    await drive(a.intent.id);
    await named(a);
    await drive(a.intent.id);
    await named(a);
    await drive(a.intent.id);
    expect([balance(a.own), balance(a.address), balance(a.payee)]).toEqual([3n * UNIT, 0n, 0n]);
    expect(await t.store.recoveries(a.intent.id)).toHaveLength(3);
  });

  it("another arrival's burn, named first by a stranger, neither credits them nor locks the owner out", async () => {
    const victim = await t.issued();
    const thief = await t.issued();
    const burn = victim.burn();
    await t.store.recordSourceTx(thief.intent.id, burn.tx);
    await t.store.recordSourceTx(victim.intent.id, burn.tx);
    await drive(thief.intent.id);
    await drive(victim.intent.id);
    expect((await t.store.sources(thief.intent.id))[0]).toMatchObject({ state: "REJECTED", reason: "SOURCE_TX_DOES_NOT_MATCH_INTENT" });
    expect([await credits(victim.intent.claimId), await credits(thief.intent.claimId)]).toEqual([1, 0]);
    expect(await t.store.recordSourceTx(thief.intent.id, `0x${hex32()}`)).toBe("RECORDED");
    // Proven now, so nobody else can name it.
    expect(await t.store.recordSourceTx((await t.issued()).intent.id, burn.tx)).toBe("CONFLICT");
    expect((await t.db.pool.query("SELECT 1 FROM quarantine WHERE network_ref = $1", [`arc:${thief.intent.id}:source`])).rowCount).toBe(1);
  });

  it("money whose burn nobody named goes back after the deadline", async () => {
    const a = await t.issued();
    const burn = a.burn();
    t.world.mint(burn.message);
    await drive(a.intent.id);
    expect(balance(a.address)).toBe(UNIT);
    t.world.time += 4000;
    await drive(a.intent.id);
    expect([balance(a.own), balance(a.payee)]).toEqual([UNIT, 0n]);
    expect(await t.store.recoveries(a.intent.id)).toHaveLength(1);
  });
});

describe("a wrong, replaced or sped-up hash never keeps the right one out", () => {
  const say = (a: Issued, hash: string) => t.store.recordSourceTx(a.intent.id, hash);
  const nothing = () => `0x${hex32()}`;
  const rows = async (a: Issued) => (await t.store.sources(a.intent.id)).map((s) => [s.sourceTx, s.state, s.reason] as const);
  const age = (a: Issued) => t.db.pool.query("UPDATE bridge_sources SET updated_at = updated_at - interval '2 hours' WHERE arrival_id = $1", [a.intent.id]);
  const paid = async (a: Issued) => [await credits(a.intent.claimId), balance(a.payee)];

  it.each(["INVOICE", "PERSONAL"] as const)("follows the right hash named after a wrong one (%s)", async (kind) => {
    const a = await t.issued(kind);
    const wrong = nothing();
    expect(await say(a, wrong)).toBe("RECORDED");
    await drive(a.intent.id, 1);
    const burn = a.burn();
    expect(await say(a, burn.tx)).toBe("RECORDED");
    await drive(a.intent.id);
    expect(await paid(a)).toEqual([1, UNIT]);
    expect((await rows(a)).map((r) => r[1])).toEqual(["SUBMITTED", "MINTED"]);
  });

  it("holds five unproven, and makes room only by giving up one that nothing was found for in an hour", async () => {
    const a = await t.issued();
    const wrong = [nothing(), nothing(), nothing(), nothing(), nothing()];
    for (const hash of wrong) expect(await say(a, hash)).toBe("RECORDED");
    await drive(a.intent.id, 1);
    const burn = a.burn();
    expect(await say(a, burn.tx)).toBe("CONFLICT");
    await age(a);
    expect(await say(a, burn.tx)).toBe("RECORDED");
    const after = await rows(a);
    expect(after.filter((r) => r[2] === "SOURCE_TX_NOT_FOUND")).toEqual([[expect.any(String), "REJECTED", "SOURCE_TX_NOT_FOUND"]]);
    expect(after.filter((r) => r[1] === "SUBMITTED")).toHaveLength(5);
    await drive(a.intent.id);
    expect(await paid(a)).toEqual([1, UNIT]);
  });

  it("looks again for one given up as not found when it is named again, and keeps every other answer", async () => {
    const a = await t.issued();
    const burn = a.burn();
    t.source.burns.delete(burn.tx); // Not on the chain yet, as far as the node says.
    await say(a, burn.tx);
    await t.store.rejected(a.intent.id, tx(burn), "SOURCE_TX_NOT_FOUND");
    t.source.add(burn);
    expect(await say(a, burn.tx)).toBe("RECORDED");
    expect((await t.store.due(1000, t.world.time + 5)).includes(a.intent.id)).toBe(true);
    await drive(a.intent.id);
    expect(await paid(a)).toEqual([1, UNIT]);

    const b = await t.issued();
    const hash = nothing();
    await say(b, hash);
    for (const reason of ["SOURCE_TX_REVERTED", "SOURCE_TX_DOES_NOT_MATCH_INTENT"]) {
      await t.db.pool.query("UPDATE bridge_sources SET state = 'REJECTED', reason = $2 WHERE arrival_id = $1", [b.intent.id, reason]);
      expect(await say(b, hash)).toBe("EXISTS");
      expect(await rows(b)).toEqual([[hash.slice(2), "REJECTED", reason]]);
    }
  });

  it("follows the replacement of a transaction that will never be mined", async () => {
    const a = await t.issued();
    const replaced = nothing();
    await say(a, replaced);
    await drive(a.intent.id);
    const speeded = a.burn();
    expect(await say(a, speeded.tx)).toBe("RECORDED");
    await drive(a.intent.id);
    expect(await paid(a)).toEqual([1, UNIT]);
    expect(await rows(a)).toContainEqual([replaced.slice(2), "SUBMITTED", null]);
  });

  it("refuses a hash already proven for another arrival, and still takes the right one", async () => {
    const other = await t.issued();
    const theirs = other.burn();
    await say(other, theirs.tx);
    await drive(other.intent.id);
    const a = await t.issued();
    expect(await say(a, theirs.tx)).toBe("CONFLICT");
    expect(await say(a, a.burn().tx)).toBe("RECORDED");
    await drive(a.intent.id);
    expect(await credits(a.intent.claimId)).toBe(1);
  });

  it("takes two named at the same moment, and credits one of two real burns as it gives the other back", async () => {
    const a = await t.issued();
    const [first, second] = [a.burn(), a.burn()];
    expect(await Promise.all([say(a, first.tx), say(a, second.tx)])).toEqual(["RECORDED", "RECORDED"]);
    await drive(a.intent.id);
    await drive(a.intent.id);
    expect([await credits(a.intent.claimId), balance(a.payee), balance(a.own), balance(a.address)]).toEqual([1, UNIT, UNIT, 0n]);
    const same = nothing();
    const b = await t.issued();
    expect((await Promise.all([say(b, same), say(b, same)])).sort()).toEqual(["EXISTS", "RECORDED"]);
  });

  it("never stays full: a row holding nothing is given up, a proven one never", async () => {
    const a = await t.issued();
    const burn = await named(a);
    await drive(a.intent.id);
    // Nineteen more that were each given up or found wrong.
    for (let i = 0; i < 19; i++) {
      await t.db.pool.query("INSERT INTO bridge_sources (arrival_id, source_tx, state, reason) VALUES ($1, $2, 'REJECTED', $3)",
        [a.intent.id, hex32(), i < 1 ? "SOURCE_TX_NOT_FOUND" : "SOURCE_TX_REVERTED"]);
    }
    for (let i = 0; i < 3; i++) {
      expect(await say(a, nothing())).toBe("RECORDED");
      const now = await rows(a);
      expect(now).toHaveLength(20);
      expect(now).toContainEqual([tx(burn), "MINTED", null]);
      expect(now.filter((r) => r[2] === "SOURCE_TX_NOT_FOUND")).toHaveLength(0);
    }
  });

  it("keeps an arrival due when a hash is named while a pass is running", async () => {
    const a = await t.issued();
    await say(a, nothing());
    const seen = (await t.store.sources(a.intent.id)).map((s) => s.sourceTx);
    await say(a, nothing());
    await t.store.schedule(a.intent.id, t.world.time + 100_000, null, seen);
    expect((await t.store.due(1000, t.world.time + 5)).includes(a.intent.id)).toBe(true);
  });
});

describe("the database itself", () => {
  it("refuses a second credit, a repeated message or nonce, and any change to a credit", async () => {
    const a = await t.issued(), b = await t.issued();
    await named(a);
    await drive(a.intent.id);
    const claim = (await t.store.claims(a.intent.id))[0]!;
    const copy = (change: Record<string, string>) => {
      const columns = ["arrival_id", "source_domain", "destination_domain", "nonce", "message_hash", "source_tx", "claim_id", "kind", "recipient", "amount_atoms", "recovery", "state", "reason", "claimed_by"];
      const values: unknown[] = [];
      const select = columns.map((c) => (c in change ? `$${values.push(change[c])}` : c));
      return t.db.pool.query(`INSERT INTO bridge_claims (${columns}) SELECT ${select} FROM bridge_claims WHERE nonce = $${values.push(claim.nonce)}`, values);
    };
    await expect(copy({ message_hash: hex32() })).rejects.toThrow(/duplicate key/);
    await expect(copy({ nonce: hex32() })).rejects.toThrow(/duplicate key/);
    await expect(copy({ nonce: hex32(), message_hash: hex32() })).rejects.toThrow(/duplicate key/);
    await expect(copy({ nonce: hex32(), message_hash: hex32(), state: "CLAIMED" })).rejects.toThrow(/duplicate key/);
    await expect(t.db.pool.query(
      `INSERT INTO bridge_credits (claim_id, source_domain, nonce, message_hash, recipient, atoms, tx_hash, submitted_by)
       SELECT claim_id, source_domain, nonce, message_hash, recipient, atoms, $1, submitted_by FROM bridge_credits WHERE claim_id = $2`,
      [hex32(), a.intent.claimId])).rejects.toThrow(/duplicate key/);
    await expect(t.db.pool.query("UPDATE bridge_credits SET atoms = 1")).rejects.toThrow();
    await expect(t.db.pool.query("DELETE FROM bridge_credits")).rejects.toThrow();
    // A claim credited under one arrival cannot be moved or rewritten into another.
    await expect(t.store.insert(a.intent, b.userId, "other", null)).rejects.toThrow("INTENT_CONFLICT");
  });
});
