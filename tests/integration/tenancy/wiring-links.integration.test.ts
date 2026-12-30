/**
 * Vault, authority and mandate must name each other before a group is used, its terms are put into force or money goes
 * in. LOCAL_UNIT: fixture chain that stores what each constructor was given.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { scValToNative, xdr } from "../../../packages/identity/test/sdk.ts";
import { assertWiring, GROUP_WASM_PINS, recordedContracts } from "../../../packages/ledger/src/index.ts";
import { call } from "../../../apps/api/test/support.ts";
import { fixtureContract } from "../identity-api/local-chain.ts";
import { createWorld, type Person, type World } from "./world.ts";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });

let w: World;
let draft: string;
beforeAll(async () => {
  w = await createWorld();
  await w.pool.query("UPDATE memberships SET status = 'LEFT' WHERE group_id = $1 AND user_id NOT IN ($2, $3)", [w.groupId, w.alice.id, w.bob.id]);
  draft = (await w.ok(w.alice, "POST", `/v1/groups/${w.groupId}/mandates`, { approvalWindowSeconds: 3600, durationSeconds: 86400 })).mandate.id;
  await w.sign(w.alice, await w.ok(w.alice, "POST", `/v1/mandates/${draft}/proposal`));
  for (const member of [w.alice, w.bob]) await w.sign(member, await w.ok(member, "POST", `/v1/mandates/${draft}/approval`));
});
afterAll(async () => { await w.close(); });
afterEach(() => w.chain.broken.clear());

const post = (who: Person, url: string, body: unknown = {}) => call(w.app, who, "POST", url, body);
const deposit = () => post(w.alice, `/v1/groups/${w.groupId}/deposit-intents`, { route: "NATIVE", amountAtoms: "1000000000" });
const activation = () => post(w.alice, `/v1/mandates/${draft}/activation`);
const other = fixtureContract("another contract");
const wiring = async () => assertWiring(w.chain.client(), GROUP_WASM_PINS, (await recordedContracts(w.pool, w.groupId))!);

const LINKS = [
  "mandate.vault", "mandate.authority", "mandate.asset", "authority.Mandate", "authority.Vault", "vault.mandate", "vault.authority", "vault.asset",
] as const;

describe("the contracts of a group name each other", () => {
  it.each(LINKS)("refuses a deposit and an activation while %s names something else", async (link) => {
    const prepared = await post(w.alice, `/v1/funding/${w.native}/operation`);
    expect(prepared.statusCode, prepared.body).toBeLessThan(500);
    w.chain.broken.set(link, other);
    const sends = w.chain.sent.length;
    for (const response of [await deposit(), await activation(), await post(w.alice, `/v1/funding/${w.referenced}/operation`)]) {
      expect(response.json().error, response.body).toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    }
    await expect(wiring()).rejects.toMatchObject({ detail: { capability: `group.${link.split(".")[0]}.wiring` } });
    expect(w.chain.sent).toHaveLength(sends);
  });

  it("refuses terms stored for another network", async () => {
    const { mandate } = (await w.pool.query<{ mandate: string }>("SELECT mandate FROM group_contracts WHERE group_id = $1", [w.groupId])).rows[0]!;
    const proposal = w.chain.group(mandate).mandate.proposal!;
    const kept = proposal.params;
    const entries = (kept as Extract<xdr.ScVal, { type: "scvMap" }>).map!;
    proposal.params = xdr.ScVal.scvMap(entries.map((e) => String(scValToNative(e.key)) === "network_id"
      ? new xdr.ScMapEntry({ key: e.key, val: xdr.ScVal.scvBytes(Buffer.alloc(32, 7)) }) : e));
    try {
      for (const response of [await deposit(), await activation()]) {
        expect(response.json().error, response.body).toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
      }
      await expect(wiring()).rejects.toMatchObject({ detail: { capability: "group.mandate.wiring" } });
    } finally {
      proposal.params = kept;
    }
  });

  it("refuses when a contract cannot be read", async () => {
    const vault = (await w.pool.query<{ authority: string }>("SELECT authority FROM group_contracts WHERE group_id = $1", [w.groupId])).rows[0]!;
    const found = w.chain.contracts.get(vault.authority)!;
    w.chain.contracts.delete(vault.authority);
    try {
      expect((await deposit()).json().error).toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
      expect((await activation()).json().error).toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    } finally {
      w.chain.contracts.set(vault.authority, found);
    }
  });

  it("does not record a new group as usable while a link is wrong, and does once it is right", async () => {
    w.chain.broken.set("authority.Mandate", other);
    const group = (await post(w.carol, "/v1/groups", { name: "wired" })).json().id as string;
    let view = (await post(w.carol, `/v1/groups/${group}/deployment`)).json();
    for (let i = 0; i < 3; i++) view = (await post(w.carol, `/v1/groups/${group}/deployment`)).json();
    expect(view.status).toBe("PENDING");
    expect((await w.pool.query("SELECT vault FROM groups WHERE id = $1", [group])).rows).toEqual([{ vault: null }]);
    w.chain.broken.clear();
    expect((await post(w.carol, `/v1/groups/${group}/deployment`)).json().status).toBe("READY");
  });

  it("never asks on the way out", async () => {
    w.chain.broken.set("authority.Mandate", other);
    w.chain.broken.set("mandate.vault", other);
    for (const [url, body] of [
      [`/v1/groups/${w.groupId}/pause`, {}], [`/v1/groups/${w.groupId}/agent/revoke`, {}], [`/v1/funding/${w.cctp}/cancellation`, {}],
      [`/v1/vaults/${w.groupId}/redemptions/1/cancellation`, {}], [`/v1/vaults/${w.groupId}/redemptions/1/unwind`, {}],
      [`/v1/vaults/${w.groupId}/redeem`, { shares: "1", minOutAtoms: "0", deadlineSeconds: 3600 }],
    ] as const) {
      const response = await post(w.alice, url, body);
      // Alice holds no shares here: a refusal for that is the vault's, and not this check's.
      expect(response.json().error?.code, url).not.toBe("CAPABILITY_UNAVAILABLE");
    }
  });

  it("puts the terms into force once everything names everything", async () => {
    expect((await activation()).statusCode).toBe(200);
    expect((await deposit()).statusCode).toBe(200);
  });
});
