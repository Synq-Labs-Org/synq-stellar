/** Real Postgres, FIXTURE chain ports. */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Refusal } from "../../../packages/domain/src/index.ts";
import { createFunding } from "../../../packages/funding/src/index.ts";
import { database, Fixture, readyDeposit, transferred } from "./support.ts";

let db: Awaited<ReturnType<typeof database>>;
beforeAll(async () => { db = await database(); }, 60_000);
afterAll(async () => { await db.drop(); }, 60_000);

describe("deposit receiver recovery", () => {
  it("returns money that arrives again after an earlier recovery", async () => {
    const chain = new Fixture();
    const { funding, intent } = await readyDeposit(db, chain, "REFERENCED");
    chain.now = intent.expiresAt + 1;
    for (let i = 0; i < 2; i++) {
      chain.balances.set(intent.receiver!, 5n);
      await funding.recover(intent.id);
      expect(chain.balances.get(intent.receiver!)).toBe(0n);
    }
  });
});

describe("unsolicited transfers into a vault", () => {
  it("cost a bounded number of one-ledger reads and never stall on an unreadable vault", async () => {
    const chain = new Fixture();
    const { intent } = await readyDeposit(db, chain, "NATIVE");
    const reads: (number | undefined)[] = [];
    const ports = chain.ports();
    const funding = createFunding(db.pool, { ...ports, stellar: { ...ports.stellar, events: async (_contracts, ledger) => {
      reads.push(ledger);
      throw new Refusal("EVENT_PAGE_LIMIT");
    } } });
    const transfers = Array.from({ length: 50 }, (_, i) => ({ ...transferred(intent.asset, randomBytes(32).toString("hex"), intent.member, intent.vault, 1n, null), ledger: 100 + i }));
    await funding.observeTransfers(intent.asset, transfers);
    expect(reads).toHaveLength(20);
    expect(reads.every((ledger) => ledger !== undefined)).toBe(true);
    const traced = await db.pool.query("SELECT count(*)::int AS n FROM quarantine WHERE reason = 'UNVERIFIED_VAULT_TRANSFER'");
    expect(traced.rows[0].n).toBe(50);
  });
});
