/** The member's side of a withdrawal over HTTP, with software passkeys and the fixture chain. LOCAL_UNIT. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { call } from "../../../apps/api/test/support.ts";
import { inKindSchema, redemptionListSchema } from "../../../packages/schemas/src/index.ts";
import { fixtureContract } from "../identity-api/local-chain.ts";
import { xdr } from "../../../packages/identity/test/sdk.ts";
import { createWorld, POOL, type World } from "./world.ts";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });

let w: World;
beforeAll(async () => { w = await createWorld(); });
afterAll(async () => { await w.close(); });

const at = (tail: string, request = "1") => `/v1/vaults/${w.groupId}/redemptions/${request}/${tail}`;
const consents = async () => (await w.pool.query<{ pool: string; auth_entry: string }>("SELECT pool, auth_entry FROM redemption_consents")).rows;

describe("withdrawal routes", () => {
  it("lists requests to members and says which are the caller's own", async () => {
    const mine = redemptionListSchema.parse(await w.ok(w.alice, "GET", `/v1/groups/${w.groupId}/redemptions`)).redemptions;
    expect(mine).toMatchObject([{ requestId: "1", mine: true, memberId: w.alice.id, state: "OPEN", reason: "MEMBER_SIGNATURE_NEEDED", payoutAtoms: null }]);
    const bobs = redemptionListSchema.parse(await w.ok(w.bob, "GET", `/v1/groups/${w.groupId}/redemptions`)).redemptions;
    expect(bobs[0]).toMatchObject({ mine: false });
  });

  it("gives another member nothing to sign for a request that is not theirs", async () => {
    for (const tail of ["unwind", "cancellation"]) {
      const response = await call(w.app, w.bob, "POST", at(tail), {});
      expect([tail, response.statusCode, response.json().error.code]).toEqual([tail, 404, "RESOURCE_NOT_FOUND"]);
    }
  });

  it("stores a consent that stays valid until the deadline, and sends nothing", async () => {
    const prepared = await w.ok(w.alice, "POST", at("unwind"));
    expect(prepared).toMatchObject({ kind: "REDEEM_UNWIND", invocation: { function: "unwind_for_exit", subInvocations: [] } });
    expect(prepared.invocation.args.map((a: { value: string }) => a.value).slice(1)).toEqual(["1", POOL]);
    const signature = w.alice.device.get(w.alice.passkey, prepared.signingPayload);
    const sends = w.chain.sent.length;

    // The route that sends operations refuses this one.
    const sent = await call(w.app, w.alice, "POST", `/v1/operations/${prepared.operationId}/signature`, signature);
    expect(sent.json().error.code).toBe("REQUEST_INVALID");
    const stolen = await call(w.app, w.bob, "POST", `/v1/operations/${prepared.operationId}/consent`, signature);
    expect(stolen.json().error.code).toBe("RESOURCE_NOT_FOUND");
    expect(await consents()).toEqual([]);

    await w.ok(w.alice, "POST", `/v1/operations/${prepared.operationId}/consent`, signature);
    const [stored, ...rest] = await consents();
    expect([rest, stored!.pool]).toEqual([[], POOL]);
    expect(w.chain.sent.length).toBe(sends);
    const entry = xdr.SorobanAuthorizationEntry.fromXdr(stored!.auth_entry, "base64");
    const credentials = (entry.credentials as unknown as { address: { signatureExpirationLedger: number } }).address;
    // A day left on the request, at five seconds a ledger.
    expect(credentials.signatureExpirationLedger - w.chain.ledger).toBeGreaterThan(17_000);

    const again = await call(w.app, w.alice, "POST", `/v1/operations/${prepared.operationId}/consent`, signature);
    expect(again.statusCode).toBeGreaterThanOrEqual(400);
    expect((await consents()).length).toBe(1);
  });

  it("cancels only through a signature of the member, and not a closed request", async () => {
    const prepared = await w.ok(w.alice, "POST", at("cancellation"));
    expect(prepared).toMatchObject({ kind: "REDEEM_CANCEL", invocation: { function: "cancel_redeem" } });
    const result = await w.sign(w.alice, prepared);
    expect(result.transaction.finality).toBe("CONFIRMED");

    await w.pool.query("UPDATE redemption_requests SET state = 'CANCELLED'");
    for (const tail of ["unwind", "cancellation"]) expect((await call(w.app, w.alice, "POST", at(tail), {})).json().error.code).toBe("REQUEST_INVALID");
    expect((await call(w.app, w.alice, "POST", at("cancellation", "9"), {})).json().error.code).toBe("RESOURCE_NOT_FOUND");
  });
});

describe("leaving in kind", () => {
  const venue = fixtureContract("venue one"), other = fixtureContract("venue two");
  const xlm = fixtureContract("xlm token"), stuck = fixtureContract("stuck token");
  let vault: string;
  const preview = async (who = w.alice) => inKindSchema.parse(await w.ok(who, "GET", `/v1/vaults/${w.groupId}/in-kind`));
  const request = (body: unknown, who = w.alice) => call(w.app, who, "POST", `/v1/vaults/${w.groupId}/redeem-in-kind`, body);

  beforeAll(async () => {
    vault = (await w.pool.query<{ vault: string }>("SELECT vault FROM group_contracts WHERE group_id = $1", [w.groupId])).rows[0]!.vault;
    w.chain.hold(vault, venue, { receipt: xlm, symbol: "native", held: 4_000_000_000n, stuck: false });
    w.chain.hold(vault, other, { receipt: stuck, symbol: "STUCK", held: 2_000_000_000n, stuck: true });
    // Neither a price nor a live mandate is needed.
    w.chain.group(vault).vault.unpriced = true;
    w.chain.group(vault).mandate.active!.paused = true;
  });

  it("lists what would arrive, and marks the token that will not move without trapping the other", async () => {
    const found = await preview();
    expect(found).toMatchObject({ vault, refused: null, baseAtoms: "10000000000", tokens: [
      { receipt: xlm, symbol: "XLM", decimals: 7, amountAtoms: "4000000000", movable: true },
      { receipt: stuck, symbol: "STUCK", amountAtoms: "2000000000", movable: false },
    ] });
    expect(await preview(w.bob)).toMatchObject({ refused: "NO_SHARES", freeShares: "0" });
  });

  it("refuses a list that leaves a token out, names one twice, or asks for more shares than the member has", async () => {
    const found = await preview();
    const body = { shares: found.freeShares, minBaseAtoms: "1", receipts: [{ receipt: xlm, minAtoms: "1" }], forfeit: [stuck] };
    for (const [change, field] of [[{ forfeit: [] }, "receipts"], [{ forfeit: [stuck, xlm] }, "receipts"], [{ shares: "999999999999" }, "shares"]] as const) {
      const response = await request({ ...body, ...change });
      expect([response.statusCode < 500, response.json().error.code !== undefined, response.body.includes(field) || field === "shares"]).toEqual([true, true, true]);
    }
    expect((await request(body, w.bob)).json().error.code).toBe("INSUFFICIENT_SHARES");
    expect((await request(body, w.mallory)).json().error.code).toBe("GROUP_NOT_FOUND");
  });

  it("says before signing that the vault's debt stops it", async () => {
    w.chain.group(vault).vault.debt = 5n;
    w.chain.group(vault).vault.pools.add(POOL);
    expect(await preview()).toMatchObject({ refused: "DEBT" });
    const response = await request({ shares: "1", minBaseAtoms: "0", receipts: [{ receipt: xlm, minAtoms: "0" }], forfeit: [stuck] });
    expect(response.json().error).toMatchObject({ code: "REQUEST_INVALID" });
    w.chain.group(vault).vault.debt = 0n;
    w.chain.group(vault).vault.pools.clear();
  });

  it("prepares the exact call for the member alone, and sends it once when they sign", async () => {
    const found = await preview();
    const body = { shares: found.freeShares, minBaseAtoms: "9900000000", receipts: [{ receipt: xlm, minAtoms: "3960000000" }], forfeit: [stuck] };
    const response = await request(body);
    expect(response.statusCode, response.body).toBe(200);
    const prepared = response.json();
    expect(prepared).toMatchObject({ kind: "REDEEM_IN_KIND", invocation: { contract: vault, function: "redeem_in_kind", subInvocations: [] } });
    expect(prepared.invocation.args.map((a: { name: string }) => a.name)).toEqual(["member", "shares", "min_base", "receipts", "forfeit"]);
    expect(prepared.invocation.args[0].value).toBe(found.account);
    const signature = w.alice.device.get(w.alice.passkey, prepared.signingPayload);
    const stolen = await call(w.app, w.bob, "POST", `/v1/operations/${prepared.operationId}/signature`, signature);
    expect(stolen.json().error.code).toBe("RESOURCE_NOT_FOUND");
    const result = await w.sign(w.alice, prepared);
    expect(result.transaction.finality).toBe("CONFIRMED");
    expect(w.chain.group(vault).vault.venues.get(venue)!.held).toBe(0n);
    expect(w.chain.group(vault).vault.venues.get(other)!.held).toBe(2_000_000_000n);
    expect(await preview()).toMatchObject({ refused: "NO_SHARES" });
  });
});

