/** A member's own money taken from a coin group or put into one, as listed for their wallet. Real Postgres, no chain. */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { walletGroupMoves } from "../../../packages/asset-groups/src/wallet-moves.ts";
import { walletGroupMovesSchema } from "../../../packages/schemas/src/index.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
const net = "33".repeat(32);
const usdc = `stellar:${net}:1:USDC-G${"A".repeat(55)}:C${"U".repeat(55)}:7`;
const vault = `C${"V".repeat(55)}`, ada = `C${"A".repeat(55)}`, bo = `C${"B".repeat(55)}`;
const adaId = randomUUID(), boId = randomUUID(), newcomer = randomUUID(), flat = randomUUID(), old = randomUUID();

beforeAll(async () => {
  db = await temporaryDatabase();
  for (const [id, name, account] of [[adaId, "Ada", ada], [boId, "Bo", bo], [newcomer, "Nu", null]]) {
    await db.pool.query("INSERT INTO users (id, display_name, network_id, smart_account) VALUES ($1,$2,$3,$4)", [id, name, net, account]);
  }
  for (const [id, chain, name] of [[flat, "44", "Flat"], [old, "55", "Old"]]) {
    await db.pool.query("INSERT INTO groups (id, chain_group_id, name, created_by) VALUES ($1,$2,$3,$4)", [id, chain!.repeat(32), name, adaId]);
  }
  await db.pool.query(`INSERT INTO asset_groups (group_id, mode, base_asset, interface_version, registry_version, usdc, xlm, founders, priced_allowed,
    mandate, authority, vault, mandate_wasm, authority_wasm, vault_wasm, created_by) VALUES ($1,'MIXED','USDC',1,1,$2,$3,$4,false,'m','a',$5,$6,$6,$6,$7)`,
    [flat, `C${"U".repeat(55)}`, `C${"X".repeat(55)}`, [ada], vault, "77".repeat(32), adaId]);
  await db.pool.query("INSERT INTO group_contracts (group_id, founders, asset, mandate, authority, vault) VALUES ($1,$2,$3,'om','oa',$4)",
    [old, [ada], `C${"U".repeat(55)}`, `C${"O".repeat(55)}`]);
  for (const group of [flat, old]) await db.pool.query("INSERT INTO memberships (group_id, user_id, role, status) VALUES ($1,$2,'CREATOR','ACTIVE'), ($1,$3,'MEMBER','ACTIVE')", [group, adaId, boId]);
});
afterAll(async () => { await db.drop(); });

const move = (kind: string, party: string | null, atoms = "500000000", over: object = {}) => ({ vault, move: kind, party, legs: [{ assetId: usdc, atoms }], ...over });
let n = 0;
/** A settled execution, a minute after the one before it. */
async function execution(key: string, moves: object[] | null, o: { group?: string; state?: string; kind?: string } = {}) {
  const id = randomUUID();
  await db.pool.query(`INSERT INTO executions (id, action_key, group_id, kind, state, tx_hash, expected, effect, updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,'{}',$7::jsonb, timestamptz '2026-12-20T00:00:00Z' + make_interval(mins => $8))`,
    [id, key, o.group ?? flat, o.kind ?? "SPONSORED", o.state ?? "CONFIRMED", (++n).toString(16).padStart(64, "0"), moves ? JSON.stringify({ ledger: 9, moves }) : "{\"ledger\":9}", n]);
  return id;
}
async function signed(user: string, kind: string, group = flat) {
  const id = randomUUID();
  await db.pool.query("INSERT INTO challenges (id, challenge, purpose, user_id, origin, rp_id, expires_at) VALUES ($1,$2,'APPROVAL',$3,'o','r', now() + interval '1 minute')", [id, Buffer.from(id), user]);
  await db.pool.query("INSERT INTO operations (id, user_id, group_id, kind, approval) VALUES ($1,$2,$3,$4,'{}')", [id, user, group, kind]);
  return `sponsor:${user}:${id}`;
}
const queued = (member: string, step: string) => `asset-withdrawal:${vault}:${member}:${"ab".repeat(32)}:${step}:${++n}`;
const list = async (user: string, page: { before?: string; limit?: number } = {}) => walletGroupMovesSchema.parse(await walletGroupMoves(db.pool, user, page));

describe("the wallet's lines for coin groups", () => {
  let put: string, took: string, paid: string, former: string, unread: string, unreadPaid: string;
  beforeAll(async () => {
    put = await execution(await signed(adaId, "DEPOSIT"), [move("deposit", ada, "500000000")]);
    took = await execution(await signed(adaId, "REDEEM_IN_KIND"), [move("take", ada, "120000001")]);
    paid = await execution(queued(ada, "pay"), [move("take", ada, "7")], { kind: "REDEMPTION" });
    former = await execution(await signed(boId, "ASSET_PAY_OUT"), [move("pay_former", ada, "8")], { state: "RECONCILED" });
    unread = await execution(await signed(adaId, "DEPOSIT"), null);
    unreadPaid = await execution(queued(ada, "pay"), null, { kind: "REDEMPTION" });
    // None of these is Ada's money moving to or from her account.
    await execution(await signed(boId, "DEPOSIT"), [move("deposit", bo)]);
    await execution(await signed(boId, "DEPOSIT"), null);
    await execution(queued(bo, "pay"), null, { kind: "REDEMPTION" });
    await execution(queued(ada, "release"), null, { kind: "REDEMPTION" });
    await execution(await signed(adaId, "PAUSE"), null);
    await execution(await signed(adaId, "DEPOSIT"), [move("deposit", ada)], { state: "FAILED" });
    await execution(await signed(adaId, "DEPOSIT"), [move("deposit", ada)], { state: "UNKNOWN" });
    await execution("asset-agent:x", [move("lend", null)], { kind: "ASSET_AGENT" });
    await execution(await signed(adaId, "DEPOSIT", old), [move("deposit", ada, "1", { vault: `C${"O".repeat(55)}` })], { group: old });
  });

  it("lists what she put in and what was paid to her, newest first, with exact amounts, the group and the transaction", async () => {
    const found = await list(adaId);
    expect(found.next).toBeNull();
    expect(found.moves.map((m) => [m.id, m.direction, m.amounts?.[0]?.atoms ?? null])).toEqual([
      [unreadPaid, "IN", null], [unread, "OUT", null], [former, "IN", "8"], [paid, "IN", "7"], [took, "IN", "120000001"], [put, "OUT", "500000000"],
    ]);
    expect(found.moves[5]).toMatchObject({ groupId: flat, groupName: "Flat", txHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
  });

  it("is only the reader's own", async () => {
    // Bo sees his own two deposits and his paid withdrawal, and not the payout he only signed for Ada.
    const bos = (await list(boId)).moves;
    expect(bos.map((m) => [m.direction, m.amounts?.[0]?.atoms ?? null])).toEqual([["IN", null], ["OUT", null], ["OUT", "500000000"]]);
    expect(bos.map((m) => m.id)).not.toContain(former);
    expect((await list(newcomer)).moves).toEqual([]);
  });

  it("pages without missing or repeating one, and tells nothing for another person's cursor", async () => {
    const all = (await list(adaId)).moves.map((m) => m.id);
    const seen: string[] = [];
    let before: string | undefined;
    do {
      const page = await list(adaId, { limit: 4, ...(before ? { before } : {}) });
      seen.push(...page.moves.map((m) => m.id));
      before = page.next ?? undefined;
    } while (before);
    expect(seen).toEqual(all);
    expect((await list(adaId, { before: (await list(boId)).moves[0]!.id })).moves).toEqual([]);
    expect((await list(adaId, { before: randomUUID() })).moves).toEqual([]);
  });

  it("keeps a move after the operation behind it was pruned, and after she left the group", async () => {
    await db.pool.query("DELETE FROM operations WHERE user_id = $1", [adaId]);
    await db.pool.query("UPDATE memberships SET status = 'LEFT' WHERE group_id = $1 AND user_id = $2", [flat, adaId]);
    // Without the operation, an unread send of hers is no longer known to have been a deposit, so it is not guessed.
    expect((await list(adaId)).moves.map((m) => m.id)).toEqual([unreadPaid, former, paid, took, put]);
  });
});
