/** What a TX_STATE group event says about its execution, as the database writes it. Real Postgres, no chain. */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readEvents } from "../../../packages/conversation/src/index.ts";
import { encodeAssetParams } from "../../../packages/mandate/src/index.ts";
import { baseParams, PAYEE, POOL_A, POOL_B, poolRule } from "../../../packages/mandate/test/asset-helpers.ts";
import { txStatePayloadSchema } from "../../../packages/schemas/src/index.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
const user = randomUUID(), group = randomUUID();
beforeAll(async () => {
  db = await temporaryDatabase();
  await db.pool.query("INSERT INTO users (id, display_name, network_id) VALUES ($1, 'Ada', $2)", [user, "33".repeat(32)]);
  await db.pool.query("INSERT INTO groups (id, chain_group_id, name, created_by) VALUES ($1,$2,'Fund',$3)", [group, "11".repeat(32), user]);
});
afterAll(async () => { await db.drop(); });

async function execution(kind: string, actionKey: string, state = "PROPOSED", denial: string | null = null, effect: string | null = null) {
  const id = randomUUID();
  await db.pool.query("INSERT INTO executions (id, action_key, group_id, kind, state, denial_code, expected, effect) VALUES ($1,$2,$3,$4,$5,$6,'{}',$7::jsonb)",
    [id, actionKey, group, kind, state, denial, effect]);
  return id;
}
/** A member's signed operation, with what they asked for kept beside it. */
async function signed(kind: string, approval: object = {}) {
  const id = randomUUID();
  await db.pool.query("INSERT INTO challenges (id, challenge, purpose, user_id, origin, rp_id, expires_at) VALUES ($1,$2,'APPROVAL',$3,'o','r', now() + interval '1 minute')",
    [id, Buffer.from(id), user]);
  await db.pool.query("INSERT INTO operations (id, user_id, group_id, kind, approval) VALUES ($1,$2,$3,$4,$5)", [id, user, group, kind, JSON.stringify(approval)]);
  return id;
}
const payload = async (id: string) => (await db.pool.query<{ payload: Record<string, unknown> }>(
  "SELECT payload FROM chat_events WHERE kind = 'TX_STATE' AND payload->>'executionId' = $1 ORDER BY seq DESC LIMIT 1", [id])).rows[0]!.payload;

describe("TX_STATE events", () => {
  it("name what the transaction was when the server knows", async () => {
    const operation = await signed("DEPOSIT");
    const cases: [string, string, string | null][] = [
      ["SPONSORED", `sponsor:${user}:${operation}`, "DEPOSIT"],
      ["SPONSORED", `sponsor:${user}:activate-${"22".repeat(32)}-1`, "MANDATE_ACTIVATE"],
      ["SPONSORED", `sponsor:${user}:${randomUUID()}`, null],
      ["REDEMPTION", "redeem:CVAULT:7:unwind-0123456789abcdef:0", "REDEMPTION_UNWIND"],
      ["REDEMPTION", "redeem:CVAULT:7:pay:0", "REDEMPTION_PAY"],
      ["AGENT_EXECUTE", "agent:x", "AGENT_EXECUTE"],
      // The coin group's worker: its keys carry the member before the request, so the step is further along.
      ...["pay", "cancel", "release"].map((step): [string, string, string] => ["REDEMPTION", `asset-withdrawal:CVAULT:CMEMBER:${"ab".repeat(32)}:${step}:0`, `REDEMPTION_${step.toUpperCase()}`]),
    ];
    for (const [kind, key, action] of cases) {
      expect([key, (await payload(await execution(kind, key))).action]).toEqual([key, action]);
    }
  });

  it("mark an expiry only where the ledger proved the transaction never took effect", async () => {
    for (const [denial, expired] of [["EXPIRED_NOT_INCLUDED", true], ["EXPIRED_UNSENT", true], ["EXPIRED_NONCE_UNUSED", true], ["SUBMIT_REJECTED", false], [null, false]] as const) {
      const id = await execution("AGENT_EXECUTE", `agent:${denial}`, "FAILED", denial);
      expect([denial, (await payload(id)).expired]).toEqual([denial, expired]);
    }
  });

  it("name the member only where the database holds that this signed operation is theirs", async () => {
    const operation = await signed("DEPOSIT");
    const event = await payload(await execution("SPONSORED", `sponsor:${user}:${operation}`));
    expect(event.memberId).toBe(user);
    expect(txStatePayloadSchema.parse(event).memberId).toBe(user);
    // The second send of an exit, from the other account, is still the same member's.
    expect((await payload(await execution("SPONSORED", `sponsor:${user}:${operation}:exit`))).memberId).toBe(user);
    for (const [kind, key] of [
      ["SPONSORED", `sponsor:${randomUUID()}:${operation}`], ["SPONSORED", `sponsor:${user}:${randomUUID()}`],
      ["SPONSORED", `sponsor:${user}:activate-${"33".repeat(32)}-1`], ["SPONSORED", "sponsor"],
      ["AGENT_EXECUTE", `agent:${user}:${operation}`], ["REDEMPTION", `redeem:${user}:${operation}:pay:0`],
    ] as const) expect([key, "memberId" in await payload(await execution(kind, key))]).toEqual([key, false]);
  });

  it("carry no amount: not what was asked for, and nothing the database cannot read", async () => {
    const operation = await signed("DEPOSIT", { amountAtoms: "500000000", amounts: { usdcAtoms: "500000000" } });
    const id = await execution("SPONSORED", `sponsor:${user}:${operation}`);
    // What the ledger answered is kept undecoded, so there is no confirmed figure here to show.
    await db.pool.query("UPDATE executions SET state = 'CONFIRMED', tx_hash = $2, effect = $3 WHERE id = $1",
      [id, "cd".repeat(32), JSON.stringify({ ledger: 9, feeCharged: "100", returnValue: "AAAACgAAAAAAAAAAAAAAAB3NZQA=" })]);
    const event = await payload(id);
    expect(Object.keys(event).sort()).toEqual(["action", "executionId", "expired", "finality", "ledger", "memberId", "state", "transaction", "txHash"]);
    expect(JSON.stringify(event)).not.toContain("500000000");
  });

  it("never stop the write of an execution, whatever its effect holds", async () => {
    const operation = await signed("DEPOSIT");
    const broken = [null, "null", "true", "7", '"text"', "[]", "[1,2]", "{}", '{"ledger":"9"}', '{"ledger":{}}', '{"ledger":[9]}', '{"ledger":null}',
      '{"returnValue":123}', '{"returnValue":{"a":[]}}', '{"observed":"x"}', '{"observed":{"vaultEffect":[]}}', '{"amounts":"lots"}', '{"memberId":"somebody"}'];
    for (const [i, effect] of broken.entries()) {
      for (const key of [`sponsor:${user}:${operation}:${i}`, `sponsor:not-a-person:not-an-operation-${i}`]) {
        const id = await execution("SPONSORED", key, "PROPOSED", null, effect);
        await db.pool.query("UPDATE executions SET state = 'CONFIRMED', tx_hash = $2 WHERE id = $1", [id, id.replaceAll("-", "").repeat(2)]);
        const event = await payload(id);
        expect([effect, event.state, event.ledger]).toEqual([effect, "CONFIRMED", null]);
        expect(txStatePayloadSchema.safeParse(event).success).toBe(true);
        expect(event.memberId).toBe(key.includes(operation) ? user : undefined);
      }
    }
  });

  it("are read by the group's members only, not by a stranger or somebody who has left", async () => {
    const stranger = randomUUID(), former = randomUUID();
    for (const [id, name] of [[stranger, "Sid"], [former, "Fay"]]) await db.pool.query("INSERT INTO users (id, display_name, network_id) VALUES ($1,$2,$3)", [id, name, "33".repeat(32)]);
    await db.pool.query("INSERT INTO memberships (group_id, user_id, role, status) VALUES ($1,$2,'CREATOR','ACTIVE'), ($1,$3,'MEMBER','LEFT')", [group, user, former]);
    const id = await execution("SPONSORED", `sponsor:${user}:${await signed("PAUSE")}`);
    const seen = (await readEvents(db.pool, user, group, { limit: 200 })).events.filter((e) => e.kind === "TX_STATE");
    expect(seen.length).toBeGreaterThan(0);
    expect((await payload(id)).memberId).toBe(user);
    for (const nobody of [stranger, former]) await expect(readEvents(db.pool, nobody, group)).rejects.toMatchObject({ code: "GROUP_NOT_FOUND" });
  });
});

describe("the figures on a confirmed TX_STATE event", () => {
  const net = "33".repeat(32);
  const usdc = `stellar:${net}:1:USDC-G${"A".repeat(55)}:C${"U".repeat(55)}:7`, xlm = `stellar:${net}:1:XLM:C${"X".repeat(55)}:7`;
  const stray = `stellar:${net}:1:FOO:C${"F".repeat(55)}:7`;
  const vault = `C${"V".repeat(55)}`, ada = `C${"A".repeat(55)}`, bo = `C${"B".repeat(55)}`;
  const coinGroup = randomUUID(), oldGroup = randomUUID(), bare = randomUUID(), adaId = randomUUID();
  beforeAll(async () => {
    await db.pool.query("INSERT INTO users (id, display_name, network_id, smart_account) VALUES ($1, 'Ada', $2, $3)", [adaId, net, ada]);
    for (const [id, n] of [[coinGroup, "44"], [oldGroup, "55"], [bare, "66"]]) {
      await db.pool.query("INSERT INTO groups (id, chain_group_id, name, created_by) VALUES ($1,$2,'Coins',$3)", [id, n!.repeat(32), adaId]);
    }
    await db.pool.query(`INSERT INTO asset_groups (group_id, mode, base_asset, interface_version, registry_version, usdc, xlm, founders, priced_allowed,
      mandate, authority, vault, mandate_wasm, authority_wasm, vault_wasm, created_by) VALUES ($1,'MIXED','USDC',1,1,$2,$3,$4,false,'m','a',$5,$6,$6,$6,$7)`,
      [coinGroup, `C${"U".repeat(55)}`, `C${"X".repeat(55)}`, [ada], vault, "77".repeat(32), adaId]);
    await db.pool.query("INSERT INTO group_contracts (group_id, founders, asset, mandate, authority, vault) VALUES ($1,$2,$3,'om','oa',$4)",
      [oldGroup, [ada], `C${"U".repeat(55)}`, `C${"O".repeat(55)}`]);
  });

  const move = (over: object = {}) => ({ vault, move: "deposit", party: ada, legs: [{ assetId: usdc, atoms: "500000000" }], ...over });
  let n = 0;
  /** Ada's signed operation, settled with this effect; the event it wrote last. */
  async function settled(effect: string | null, options: { group?: string; state?: string } = {}) {
    const own = randomUUID();
    await db.pool.query("INSERT INTO challenges (id, challenge, purpose, user_id, origin, rp_id, expires_at) VALUES ($1,$2,'APPROVAL',$3,'o','r', now() + interval '1 minute')", [own, Buffer.from(own), adaId]);
    await db.pool.query("INSERT INTO operations (id, user_id, group_id, kind, approval) VALUES ($1,$2,$3,'DEPOSIT','{}')", [own, adaId, options.group ?? coinGroup]);
    const id = randomUUID();
    await db.pool.query("INSERT INTO executions (id, action_key, group_id, kind, state, expected) VALUES ($1,$2,$3,'SPONSORED','SUBMITTED','{}')",
      [id, `sponsor:${adaId}:${own}`, options.group ?? coinGroup]);
    await db.pool.query("UPDATE executions SET state = $2, tx_hash = $3, effect = $4::jsonb WHERE id = $1",
      [id, options.state ?? "CONFIRMED", (++n).toString(16).padStart(64, "0"), effect]);
    return payload(id);
  }
  const moves = (...list: object[]) => JSON.stringify({ ledger: 9, feeCharged: "100", moves: list });

  it("copies what the recorded vault moved in its recorded coins, and says whose it was", async () => {
    const event = await settled(moves(move()));
    expect(event).toMatchObject({ amounts: [{ assetId: usdc, atoms: "500000000" }], moved: "deposit", ownMoney: true, memberId: adaId });
    expect(txStatePayloadSchema.parse(event)).toMatchObject({ amounts: [{ assetId: usdc, atoms: "500000000" }], moved: "deposit", ownMoney: true });
    expect((await settled(moves(move({ legs: [{ assetId: usdc, atoms: "1" }, { assetId: xlm, atoms: "170141183460469231731687303715884105727" }] })))).amounts).toHaveLength(2);
    expect((await settled(moves(move({ vault: `C${"O".repeat(55)}` })), { group: oldGroup })).amounts).toHaveLength(1);
    // A stranger's contract said so too: only the group's own counts.
    expect((await settled(moves(move({ vault: `C${"Z".repeat(55)}`, legs: [{ assetId: usdc, atoms: "9" }] }), move()))).amounts).toEqual([{ assetId: usdc, atoms: "500000000" }]);
  });

  it("counts a payout helped by pools only where the group's recorded terms name each as a pool", async () => {
    const terms = encodeAssetParams(baseParams({ pools: [poolRule(POOL_A, 0)], expensePayee: [PAYEE] }));
    await db.pool.query("INSERT INTO asset_terms (group_id, hash, version, params_xdr, terms_text) VALUES ($1,$2,1,$3,'t')", [coinGroup, terms.hash, terms.xdrHex]);
    const took = (pools: unknown, over: object = {}) => moves(move({ move: "take", pools, ...over }));
    for (const kind of ["take", "pay_former"]) expect((await settled(took([POOL_A], { move: kind }))).amounts).toEqual([{ assetId: usdc, atoms: "500000000" }]);
    const cases: [string, string, string?][] = [
      ["a pool the terms do not name", took([POOL_B])], ["one named and one not", took([POOL_A, POOL_B])], ["an address the terms name only as a payee", took([PAYEE])],
      ["not a payout", took([POOL_A], { move: "deposit" })], ["pools not a list", took("x")], ["an empty list", took([])], ["not an address", took([7])], ["half an address", took(["CAAA"])],
      ["a group with no terms of this kind", took([POOL_A], { vault: `C${"O".repeat(55)}` }), oldGroup],
    ];
    for (const [what, effect, group] of cases) {
      const event = await settled(effect, group ? { group } : {});
      expect([what, event.state, event.amounts, event.moved]).toEqual([what, "CONFIRMED", undefined, undefined]);
    }
  });

  it("does not credit the signer with somebody else's money", async () => {
    for (const party of [bo, null, 7]) {
      const event = await settled(moves(move({ move: "pay_former", party })));
      expect([party, event.memberId, event.amounts !== undefined, "ownMoney" in event]).toEqual([party, adaId, true, false]);
    }
  });

  it("gives no figure, and never stops the write, for anything that does not read", async () => {
    const leg = (over: object) => moves(move({ legs: [{ assetId: usdc, atoms: "5", ...over }] }));
    const cases: [string, string | null][] = [
      ["no effect", null], ["a scalar", "7"], ["no moves", "{}"], ["moves not a list", '{"moves":"x"}'], ["an empty list", '{"moves":[]}'], ["holes", '{"moves":[null,7,"x",[]]}'],
      ["another vault", moves(move({ vault: `C${"Z".repeat(55)}` }))], ["two of the vault", moves(move(), move())], ["no word for it", moves(move({ move: "borrowed" }))], ["no move", moves(move({ move: null }))],
      ["legs not a list", moves(move({ legs: "x" }))], ["no legs", moves(move({ legs: [] }))], ["three legs", moves(move({ legs: [1, 2, 3] }))], ["a leg that is text", moves(move({ legs: ["x"] }))],
      ["a coin that is not the vault's", leg({ assetId: stray })], ["a coin that is a number", leg({ assetId: 7 })], ["a coin that is not an ID", leg({ assetId: `C${"U".repeat(55)}` })],
      ["the same coin twice", moves(move({ legs: [{ assetId: usdc, atoms: "1" }, { assetId: usdc, atoms: "1" }] }))],
      ["a number for atoms", leg({ atoms: 5 })], ["zero", leg({ atoms: "0" })], ["negative", leg({ atoms: "-5" })], ["a fraction", leg({ atoms: "1.5" })],
      ["past i128", leg({ atoms: "170141183460469231731687303715884105728" })], ["forty digits", leg({ atoms: "1".repeat(40) })], ["atoms missing", moves(move({ legs: [{ assetId: usdc }] }))],
    ];
    for (const [what, effect] of cases) {
      const event = await settled(effect);
      expect([what, event.state, event.amounts, event.moved, event.ownMoney]).toEqual([what, "CONFIRMED", undefined, undefined, undefined]);
      expect(txStatePayloadSchema.safeParse(event).success).toBe(true);
    }
    expect((await settled(moves(move()), { group: bare })).amounts).toBeUndefined();
  });

  it("puts figures on confirmed events only, the same when the row is reconciled", async () => {
    for (const state of ["UNKNOWN", "FAILED"]) expect((await settled(moves(move()), { state })).amounts).toBeUndefined();
    const first = await settled(moves(move()));
    await db.pool.query("UPDATE executions SET state = 'RECONCILED' WHERE id = $1", [first.executionId]);
    expect(await payload(first.executionId as string)).toEqual({ ...first, state: "RECONCILED" });
  });

  it("leaves old events as they are, and reads one whose figure has another shape", async () => {
    const before = await settled('{"ledger":9}');
    expect(Object.keys(before)).not.toContain("amounts");
    const odd = txStatePayloadSchema.parse({ ...before, amounts: [{ assetId: usdc, atoms: 5 }], moved: "gifted", ownMoney: "yes" });
    expect([odd.amounts, odd.moved, odd.ownMoney, odd.state]).toEqual([undefined, undefined, undefined, "CONFIRMED"]);
    for (const amounts of [[], "x", [{ assetId: usdc, atoms: "1", extra: 1 }]]) expect(txStatePayloadSchema.parse({ ...before, amounts }).amounts).toBeUndefined();
  });

  it("looks up the vault, its coins and the signer by primary key", async () => {
    const client = await db.pool.connect();
    try {
      await client.query("SET enable_seqscan = off");
      for (const [sql, table] of [
        ["SELECT vault, usdc, xlm FROM asset_groups WHERE group_id = $1", "asset_groups"], ["SELECT vault, asset FROM group_contracts WHERE group_id = $1", "group_contracts"],
        ["SELECT smart_account FROM users WHERE id = $1", "users"], ["SELECT kind, user_id FROM operations WHERE id = $1", "operations"],
      ]) {
        const plan = (await client.query(`EXPLAIN ${sql}`, [randomUUID()])).rows.map((r) => r["QUERY PLAN"]).join(" ");
        expect(plan).toMatch(new RegExp(`Index (Only )?Scan using ${table}_`));
      }
    } finally { client.release(true); }
  });

  it("does not wait for a lock somebody holds on the group, the vault's record or the signer", async () => {
    const holder = await db.pool.connect(), writer = await db.pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM asset_groups WHERE group_id = $1 FOR UPDATE", [coinGroup]);
      await holder.query("SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [adaId]);
      await writer.query("SET lock_timeout = '500ms'");
      const id = randomUUID();
      await db.pool.query("INSERT INTO executions (id, action_key, group_id, kind, state, expected) VALUES ($1,$2,$3,'AGENT_EXECUTE','SUBMITTED','{}')", [id, `agent:${id}`, coinGroup]);
      await writer.query("UPDATE executions SET state = 'CONFIRMED', tx_hash = $2, effect = $3::jsonb WHERE id = $1", [id, "ab".repeat(32), moves(move({ move: "lend", party: null }))]);
      expect((await payload(id)).moved).toBe("lend");
    } finally {
      await holder.query("ROLLBACK");
      holder.release(); writer.release(true);
    }
  });
});
