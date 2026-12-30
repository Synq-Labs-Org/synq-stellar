/**
 * A member whose smart account no longer passes the account check moves no money into a group and gives it no authority,
 * and can still do everything that gets money or authority out. LOCAL_UNIT: fixture chain, software passkeys.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { call } from "../../../apps/api/test/support.ts";
import { fixtureContract } from "../identity-api/local-chain.ts";
import { addPasskey } from "../identity-api/support.ts";
import { approval, addPasskey as addBuyPasskey } from "../recurring/fixtures.ts";
import { createWorld, POOL, type Person, type World } from "./world.ts";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });

let w: World;
let accounts: Map<string, string>;
beforeAll(async () => {
  w = await createWorld();
  accounts = new Map((await w.pool.query<{ id: string; smart_account: string }>("SELECT id, smart_account FROM users WHERE smart_account IS NOT NULL")).rows.map((r) => [r.id, r.smart_account]));
});
afterAll(async () => { await w.close(); });

const tamper = (who: Person) => w.chain.foreign.add(accounts.get(who.id)!);
const restore = (who: Person) => w.chain.foreign.delete(accounts.get(who.id)!);
const post = (who: Person, url: string, body: unknown = {}) => call(w.app, who, "POST", url, body);
const sign = (who: Person, prepared: { operationId: string; signingPayload: string }) =>
  post(who, `/v1/operations/${prepared.operationId}/signature`, who.device.get(who.passkey, prepared.signingPayload));
const refused = (r: { statusCode: number; json(): { error?: { code: string } } }) => expect(r.json().error?.code, JSON.stringify(r.json())).toBe("ACCOUNT_NOT_VERIFIED");
const deposits = () => `/v1/groups/${w.groupId}/deposit-intents`;
const binding = async (who: Person) => (await w.pool.query<{ status: string }>("SELECT status FROM wallet_bindings WHERE user_id = $1", [who.id])).rows[0]?.status;

describe("money in and authority given need a verified account", () => {
  it("checks and records an account that has no row yet, with three reads of the ledger", async () => {
    // Carol has an account and nothing has checked it: the table keeps its history, so a fresh member is used.
    expect(await binding(w.carol)).toBeUndefined();
    const group = (await post(w.carol, "/v1/groups", { name: "first use" })).json().id as string;
    const before = w.chain.reads;
    const view = await post(w.carol, `/v1/groups/${group}/deployment`);
    expect(view.statusCode, view.body).toBe(200);
    expect(await binding(w.carol)).toBe("VERIFIED");
    // Instance, rules, then everything once more. The rest of the reads are the deployment's own.
    expect(w.chain.reads - before).toBeGreaterThanOrEqual(3);
  });

  it("refuses a deposit at intent, at prepare and at send, the burn and the receiver", async () => {
    const intent = (await post(w.alice, deposits(), { route: "NATIVE", amountAtoms: "2000000000" })).json();
    const prepared = (await post(w.alice, `/v1/funding/${intent.intentId}/operation`)).json();
    const sends = w.chain.sent.length;
    tamper(w.alice);
    try {
      refused(await sign(w.alice, prepared));
      refused(await post(w.alice, `/v1/funding/${intent.intentId}/operation`));
      refused(await post(w.alice, deposits(), { route: "NATIVE", amountAtoms: "2000000000" }));
      refused(await post(w.alice, deposits(), { route: "REFERENCED", amountAtoms: "50000000" }));
      refused(await post(w.alice, `/v1/funding/${w.cctp}/burn`));
      refused(await post(w.alice, `/v1/funding/${w.referenced}/operation`));
      expect(w.chain.sent).toHaveLength(sends);
      expect(await binding(w.alice)).toBe("NOT_VERIFIED");
    } finally {
      restore(w.alice);
    }
    // The signature was not used up, so it goes through once the account passes again.
    expect((await sign(w.alice, prepared)).statusCode).toBe(200);
  });

  it("refuses to propose, approve and activate", async () => {
    const terms = { approvalWindowSeconds: 3600, durationSeconds: 86400 };
    await w.pool.query("UPDATE memberships SET status = 'LEFT' WHERE group_id = $1 AND user_id NOT IN ($2, $3)", [w.groupId, w.alice.id, w.bob.id]);
    const next = (await post(w.alice, `/v1/groups/${w.groupId}/mandates`, terms)).json().mandate;
    const proposal = (await post(w.alice, `/v1/mandates/${next.id}/proposal`)).json();
    tamper(w.alice);
    refused(await sign(w.alice, proposal));
    refused(await post(w.alice, `/v1/mandates/${next.id}/proposal`));
    restore(w.alice);
    expect((await sign(w.alice, proposal)).statusCode).toBe(200);

    const approve = (await post(w.bob, `/v1/mandates/${next.id}/approval`)).json();
    tamper(w.bob);
    refused(await sign(w.bob, approve));
    refused(await post(w.bob, `/v1/mandates/${next.id}/approval`));
    restore(w.bob);
    expect((await sign(w.bob, approve)).statusCode).toBe(200);
    expect((await sign(w.alice, (await post(w.alice, `/v1/mandates/${next.id}/approval`)).json())).statusCode).toBe(200);

    const sends = w.chain.sent.length;
    tamper(w.bob);
    refused(await post(w.bob, `/v1/mandates/${next.id}/activation`));
    expect(w.chain.sent).toHaveLength(sends);
    restore(w.bob);
    expect((await post(w.bob, `/v1/mandates/${next.id}/activation`)).statusCode).toBe(200);

    tamper(w.alice);
    restore(w.alice);
  });

  it("creates no group contracts while any founder fails, and none for a lone founder who fails", async () => {
    for (const [founder, other] of [[w.bob, null], [w.mallory, w.bob]] as const) {
      const group = (await post(founder, "/v1/groups", { name: "checked" })).json().id as string;
      if (other) await w.pool.query("INSERT INTO memberships (group_id, user_id, role, status) VALUES ($1,$2,'MEMBER','ACTIVE')", [group, other.id]);
      const sends = w.chain.sent.length;
      tamper(other ?? founder);
      refused(await post(founder, `/v1/groups/${group}/deployment`));
      expect(w.chain.sent).toHaveLength(sends);
      expect((await w.pool.query("SELECT 1 FROM group_contracts WHERE group_id = $1", [group])).rowCount).toBe(0);
      restore(other ?? founder);
      expect((await post(founder, `/v1/groups/${group}/deployment`)).statusCode).toBe(200);
    }
  });

  it("refuses an approval of a recurring buy", async () => {
    const passkey = await addBuyPasskey(w.pool, w.bob.id);
    const { rows } = await w.pool.query<{ terms_hash: string }>("SELECT terms_hash FROM recurring_buys WHERE id = $1", [w.recurringBuy]);
    tamper(w.bob);
    refused(await post(w.bob, `/v1/recurring-buys/${w.recurringBuy}/approval`, await approval(passkey, w.bob.id, { termsHash: rows[0]!.terms_hash })));
    restore(w.bob);
    expect((await w.pool.query("SELECT 1 FROM recurring_approvals")).rowCount).toBe(0);
  });
});

describe("ways out never ask", () => {
  beforeAll(() => tamper(w.alice));

  it("pause", async () => {
    const prepared = (await post(w.alice, `/v1/groups/${w.groupId}/pause`)).json();
    expect((await sign(w.alice, prepared)).statusCode).toBe(200);
  });

  it("revoke the agent", async () => {
    const response = await post(w.alice, `/v1/groups/${w.groupId}/agent/revoke`);
    expect(response.statusCode, response.body).toBe(200);
    expect((await w.pool.query("SELECT 1 FROM operations WHERE id = $1", [response.json().operationId])).rowCount).toBe(1);
  });

  it("repay a debt, which leaving in kind needs", async () => {
    const group = (await post(w.dave, "/v1/groups", { name: "solo" })).json().id as string;
    let view = (await post(w.dave, `/v1/groups/${group}/deployment`)).json();
    for (let i = 0; i < 4 && view.status !== "READY"; i++) view = (await post(w.dave, `/v1/groups/${group}/deployment`)).json();
    expect(view.status).toBe("READY");
    const repay = () => post(w.dave, `/v1/vaults/${group}/repayment`, { pool: POOL, amountAtoms: "1", fromWallet: false });
    tamper(w.dave);
    const allowed = await repay();
    restore(w.dave);
    expect(allowed.statusCode, allowed.body).toBe(200);
  });

  it("stop a recurring buy", async () => {
    expect((await post(w.alice, `/v1/recurring-buys/${w.recurringBuy}/stop`)).statusCode).toBe(200);
  });

  it("cancel a deposit", async () => {
    const prepared = (await post(w.alice, `/v1/funding/${w.cctp}/cancellation`)).json();
    expect((await sign(w.alice, prepared)).statusCode).toBe(200);
  });

  it("consent to an unwind and cancel a redemption", async () => {
    const at = `/v1/vaults/${w.groupId}/redemptions/1`;
    const unwind = (await post(w.alice, `${at}/unwind`)).json();
    const consent = await post(w.alice, `/v1/operations/${unwind.operationId}/consent`, w.alice.device.get(w.alice.passkey, unwind.signingPayload));
    expect(consent.statusCode, consent.body).toBe(200);
    expect((await sign(w.alice, (await post(w.alice, `${at}/cancellation`)).json())).statusCode).toBe(200);
  });

  it("withdraw: by request and in kind", async () => {
    const requested = await post(w.alice, `/v1/vaults/${w.groupId}/redeem`, { shares: "1000000", minOutAtoms: "1", deadlineSeconds: 3600 });
    expect(requested.statusCode, requested.body).toBe(200);
    // The fixture chain runs no contract code, so it has no request_redeem to include: prepared is as far as it goes.
    const { vault } = (await w.pool.query<{ vault: string }>("SELECT vault FROM group_contracts WHERE group_id = $1", [w.groupId])).rows[0]!;
    const venue = fixtureContract("venue"), token = fixtureContract("token");
    w.chain.hold(vault, venue, { receipt: token, symbol: "native", held: 4_000_000_000n, stuck: false });
    const found = (await call(w.app, w.alice, "GET", `/v1/vaults/${w.groupId}/in-kind`)).json();
    const kind = await post(w.alice, `/v1/vaults/${w.groupId}/redeem-in-kind`, { shares: found.freeShares, minBaseAtoms: "0", receipts: [{ receipt: token, minAtoms: "0" }], forfeit: [] });
    expect(kind.statusCode, kind.body).toBe(200);
    expect((await sign(w.alice, kind.json())).statusCode).toBe(200);
  });

  it("remove a passkey", async () => {
    restore(w.alice);
    const http = async (cookie: string | null, method: "GET" | "POST", url: string, body?: unknown) => {
      const r = await call(w.app, cookie ? { id: w.alice.id, token: cookie.split("=")[1]! } : null, method, url, body);
      return { status: r.statusCode, body: r.json(), cookie: null };
    };
    const submit = (operation: { operationId: string; credentialId: string; signingPayload: string }) =>
      post(w.alice, `/v1/account/operations/${operation.operationId}/signature`, w.alice.device.get(operation.credentialId, operation.signingPayload));
    const [recovery] = (await w.pool.query<{ credential_id: string }>("SELECT credential_id FROM credentials WHERE user_id = $1 AND role = 'RECOVERY'", [w.alice.id])).rows;
    const replacement = await addPasskey(http, w.alice, "OWNER");
    // The world already holds the prepared addition of the recovery passkey's rule.
    expect((await submit(w.accountOperation as unknown as Parameters<typeof submit>[0])).statusCode).toBe(200);
    tamper(w.alice);
    const rotate = async () => (await post(w.alice, "/v1/account/rotation",
      { signerCredentialId: recovery!.credential_id, oldCredentialId: w.alice.passkey, replacementCredentialId: replacement })).json();
    for (let step = 0; step < 2; step++) {
      const sent = await submit((await rotate()).operation);
      expect(sent.statusCode, sent.body).toBe(200);
    }
  });
});
