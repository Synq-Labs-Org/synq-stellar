/** The FundingPort the API is built with, on real Postgres. FIXTURE chain (support.ts). */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FundingPort } from "../../../apps/api/src/ports.ts";
import { createFunding, createFundingPort } from "../../../packages/funding/src/index.ts";
import { STELLAR } from "../../../plugins/cctp/src/index.ts";
import { depositIntentSchema, fundingStatusSchema } from "../../../packages/schemas/src/index.ts";
import { contract, database, deposited, Fixture, NOW } from "./support.ts";

let db: Awaited<ReturnType<typeof database>>;
beforeAll(async () => { db = await database(); });
afterAll(async () => { await db.drop(); });

describe("FundingPort", () => {
  it("binds the intent to the session's member and shows funded only after the vault's credit", async () => {
    const chain = new Fixture();
    const funding = createFunding(db.pool, chain.ports());
    const deployed: string[] = [];
    const port: FundingPort = createFundingPort({
      pool: db.pool, funding, now: () => NOW,
      contracts: async () => ({ vault: (await db.pool.query("SELECT vault FROM groups")).rows[0].vault as string, asset: STELLAR.usdc }),
      quote: async () => ({ ledger: 1, totalShares: 0n, nav: 0n, debt: 0n }),
      receiver: () => { const address = contract(); return { address, deploy: async (i) => { deployed.push(i.receiver!); chain.register(i); } }; },
    });
    const request = { route: "CCTP" as const, amountAtoms: "10000000", minSharesAtoms: "10000000" };
    await expect(port.createDepositIntent(db.userId, db.groupId, request, "k1")).rejects.toThrow("GROUP_NOT_FOUND");
    await db.pool.query("INSERT INTO memberships (group_id, user_id, role, status) VALUES ($1,$2,'CREATOR','ACTIVE')", [db.groupId, db.userId]);
    await expect(port.createDepositIntent(db.userId, db.groupId, request, "k1")).rejects.toThrow("MEMBER_ACCOUNT_MISSING");
    const member = contract(), vault = contract();
    await db.pool.query("UPDATE users SET smart_account = $1", [member]);
    await db.pool.query("UPDATE groups SET vault = $1", [vault]);
    await expect(port.createDepositIntent(db.userId, db.groupId, request, "k1")).rejects.toThrow("MANDATE_NOT_OPEN");
    await db.pool.query("INSERT INTO mandates (group_id, version, hash, state, params, terms, voters_hash) VALUES ($1,1,$2,'ACTIVE','{}','{}',$2)", [db.groupId, "33".repeat(32)]);
    await expect(port.createDepositIntent(db.userId, db.groupId, { ...request, amountAtoms: "10000001" }, "k2")).rejects.toThrow("REQUEST_INVALID");

    const intent = depositIntentSchema.parse(await port.createDepositIntent(db.userId, db.groupId, request, "k1"));
    expect(intent).toMatchObject({ receiver: deployed[0], mandateHash: "33".repeat(32), feeAtoms: "0", muxId: null });
    expect((await funding.store.get(intent.intentId)).intent).toMatchObject({ member, vault, recovery: member });

    const native = depositIntentSchema.parse(await port.createDepositIntent(db.userId, db.groupId, { ...request, route: "NATIVE" }, "k3"));
    expect(native.receiver).toBe(vault);

    expect(await port.status("00000000-0000-0000-0000-000000000000", intent.intentId)).toBeNull();
    expect(fundingStatusSchema.parse(await port.status(db.userId, intent.intentId))).toMatchObject({ funded: false, state: "CREATED" });
    // Another browser holds only the id: the terms come from the server, to the member who made the intent.
    expect(fundingStatusSchema.parse(await port.status(db.userId, native.intentId))).toMatchObject({ intent: native });
    const tx = "44".repeat(32);
    await funding.markReady(native.intentId);
    await funding.recordDepositTx(native.intentId, tx);
    chain.events.push(deposited(vault, tx, member, 10_000_000n, 10_000_000n));
    await funding.confirmCredit(native.intentId);
    expect(fundingStatusSchema.parse(await port.status(db.userId, native.intentId))).toMatchObject({ funded: true, creditTxHash: tx, creditedShares: "10000000" });
    expect(await port.status(db.userId, native.intentId)).not.toHaveProperty("intent");
  });
});
