/** The recorded binding against a real database and a fixture ledger. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAccountBindings } from "../../../packages/identity/src/index.ts";
import { createDatabase, createUser, sha256 } from "../../../apps/api/test/support.ts";
import { ACCOUNT, accountLedger, LEDGER, passkey, PINS, ruleFor } from "../../../packages/identity/test/account-ledger.ts";

let db: Awaited<ReturnType<typeof createDatabase>>;
beforeAll(async () => { db = await createDatabase(); });
afterAll(async () => { await db.drop(); });

describe("P19-T03 recorded account binding", () => {
  it("reads again every time, so an account that changed is refused the next moment", async () => {
    const owner = passkey(1);
    const stranger = passkey(7);
    const ledger = accountLedger({ rules: [ruleFor(0, owner)] });
    const bindings = createAccountBindings({ pool: db.pool, client: ledger.client, ...PINS });
    const user = await createUser(db.pool, "Member", ACCOUNT);
    await db.pool.query("UPDATE users SET network_id = $2 WHERE id = $1", [user, ledger.client.network.networkId]);
    await db.pool.query("INSERT INTO credentials (credential_id, user_id, public_key, authenticator_kind, role) VALUES ($1,$2,$3,'EMULATOR','OWNER')",
      [owner.credentialId, user, owner.publicKey]);
    const row = async () => (await db.pool.query("SELECT status, reason, capabilities, checked_ledger FROM wallet_bindings WHERE user_id = $1", [user])).rows;

    expect(await bindings.requireVerified(user)).toBe(ACCOUNT);
    expect(await row()).toEqual([{ status: "VERIFIED", reason: null, capabilities: ["ACCOUNT"], checked_ledger: String(LEDGER) }]);

    ledger.state.spec = { rules: [ruleFor(0, owner), ruleFor(1, stranger)] };
    ledger.state.sequence = LEDGER + 1;
    await expect(bindings.requireVerified(user)).rejects.toMatchObject({ code: "ACCOUNT_NOT_VERIFIED", detail: { field: "KEY_UNKNOWN" } });
    expect(await row()).toEqual([{ status: "NOT_VERIFIED", reason: "KEY_UNKNOWN", capabilities: [], checked_ledger: String(LEDGER + 1) }]);

    // An outage is not evidence: nothing is recorded and nothing is allowed.
    ledger.state.down = true;
    await expect(bindings.requireVerified(user)).rejects.toThrow("READ_UNAVAILABLE");
    expect((await row())[0].status).toBe("NOT_VERIFIED");

    // A node from behind the last recorded check is not believed, whatever it says.
    ledger.state.down = false;
    ledger.state.spec = { rules: [ruleFor(0, owner)] };
    ledger.state.sequence = LEDGER;
    await expect(bindings.requireVerified(user)).rejects.toMatchObject({ code: "READ_UNAVAILABLE", detail: { field: "BEHIND" } });
    expect((await row())[0]).toMatchObject({ status: "NOT_VERIFIED", checked_ledger: String(LEDGER + 1) });
    // Nor is an older answer that arrives while a newer one is being recorded.
    ledger.state.sequence = LEDGER + 2;
    let newer = false;
    ledger.state.onRead = () => {
      if (newer) return;
      newer = true;
      void db.pool.query("UPDATE wallet_bindings SET checked_ledger = $2 WHERE user_id = $1", [user, LEDGER + 9]);
    };
    await expect(bindings.requireVerified(user)).rejects.toMatchObject({ code: "READ_UNAVAILABLE", detail: { field: "BEHIND" } });
    ledger.state.onRead = () => {};

    const stranded = await createUser(db.pool, "No account");
    await expect(bindings.requireVerified(stranded)).rejects.toMatchObject({ code: "MEMBER_ACCOUNT_MISSING" });
    const foreign = await createUser(db.pool, "Other network", ACCOUNT.replace(/.$/, "A"));
    await db.pool.query("UPDATE users SET network_id = $2 WHERE id = $1", [foreign, sha256("other")]);
    await expect(bindings.requireVerified(foreign)).rejects.toMatchObject({ code: "NETWORK_MISMATCH" });
  });
});
