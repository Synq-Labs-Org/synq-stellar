import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withTransaction, type Pool } from "@sync-stellar/ledger";
import { temporaryDatabase } from "../../ledger/test/db.ts";
import { createSessions, hashToken, linkMethod, recordStepUp, removeMethod, signInWith, stepTarget, walletLookup, type ProvenMethod, type StepProof } from "../src/index.ts";
import { Keypair } from "./sdk.ts";

const NETWORK = "cee0302d59844d32bdca915c8203dd44b33fbb7edc19051ea37abedf28ecd472";
const sha = (t: string) => createHash("sha256").update(t).digest("hex");
const email = (name = randomUUID()): ProvenMethod => ({ kind: "EMAIL", lookup: sha(name), sealed: `sealed:${name}` });
const wallet = (address = Keypair.random().publicKey()): ProvenMethod => ({ kind: "WALLET", lookup: walletLookup(NETWORK, "1", address), address });
const admit = async () => {};

describe("which member a proven email or wallet belongs to", () => {
  let db: Awaited<ReturnType<typeof temporaryDatabase>>;
  let pool: Pool;
  beforeAll(async () => { db = await temporaryDatabase(); pool = db.pool; });
  afterAll(() => db.drop());

  const enter = (m: ProvenMethod) => withTransaction(pool, (c) => signInWith(c, m, NETWORK, admit));
  const session = async (userId: string) => hashToken((await createSessions(pool, { ttlSeconds: 600, now: Date.now }).issue(userId)).token);
  const targetOf = (m: ProvenMethod) => (m.kind === "WALLET" ? m.address : m.lookup);
  const confirm = (userId: string, hash: string, action: Parameters<typeof stepTarget>[0], canonical: string, proof: StepProof) =>
    withTransaction(pool, (c) => recordStepUp(c, userId, hash, { action, target: stepTarget(action, canonical) }, proof));
  const link = (userId: string, hash: string, m: ProvenMethod, replace = false) => withTransaction(pool, (c) => linkMethod(c, userId, hash, m, replace));
  const remove = (userId: string, hash: string, id: string) => withTransaction(pool, (c) => removeMethod(c, userId, hash, id));
  const methods = async (userId: string) => (await pool.query<{ id: string; kind: string }>("SELECT id, kind FROM login_methods WHERE user_id = $1 AND removed_at IS NULL ORDER BY verified_at", [userId])).rows;
  const passkey = (userId: string) => pool.query(
    "INSERT INTO credentials (credential_id, user_id, public_key, authenticator_kind, role) VALUES ($1,$2,$3,'EMULATOR','OWNER')", [randomUUID(), userId, Buffer.from("04", "hex")]);

  it("makes one member for one address, whatever runs at once, and nothing on the chain", async () => {
    const m = email();
    const all = await Promise.all(Array.from({ length: 20 }, () => enter(m)));
    expect(new Set(all.map((r) => r.userId)).size).toBe(1);
    expect(all.filter((r) => r.created)).toHaveLength(1);
    expect((await pool.query("SELECT smart_account, username FROM users WHERE id = $1", [all[0]!.userId])).rows).toEqual([{ smart_account: null, username: null }]);
    expect((await pool.query("SELECT 1 FROM executions")).rowCount).toBe(0);
    expect((await pool.query("SELECT 1 FROM activation_grants")).rowCount).toBe(0);
  });

  it("makes nobody when new members are not admitted, and still knows the old ones", async () => {
    const [known, stranger] = [email(), email()];
    const { userId } = await enter(known);
    const full = async () => { throw new Error("full"); };
    await expect(withTransaction(pool, (c) => signInWith(c, stranger, NETWORK, full))).rejects.toThrow("full");
    expect((await pool.query("SELECT 1 FROM login_methods WHERE lookup = $1", [stranger.lookup])).rowCount).toBe(0);
    expect((await withTransaction(pool, (c) => signInWith(c, known, NETWORK, full))).userId).toBe(userId);
  });

  it("adds a method only with a fresh proof for exactly it, used once", async () => {
    const { userId } = await enter(email());
    const hash = await session(userId);
    const w = wallet();
    await expect(link(userId, hash, w)).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
    await confirm(userId, hash, "LINK_WALLET", targetOf(w), "EMAIL");
    await expect(link(userId, hash, wallet())).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
    await expect(link(userId, await session(userId), w)).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
    await link(userId, hash, w);
    expect((await enter(w)).userId).toBe(userId);
    const [, added] = await methods(userId);
    await expect(remove(userId, hash, added!.id)).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
  });

  it("never takes a method from another member", async () => {
    const [a, b] = [email(), wallet()];
    const [first, second] = [await enter(a), await enter(b)];
    const hash = await session(second.userId);
    await confirm(second.userId, hash, "LINK_EMAIL", targetOf(a), "WALLET");
    await expect(link(second.userId, hash, a)).rejects.toMatchObject({ code: "LOGIN_METHOD_TAKEN" });
    expect((await enter(a)).userId).toBe(first.userId);
    expect(await methods(second.userId)).toHaveLength(1);
  });

  it("does not take an email as proof from someone with a passkey, a wallet or an account", async () => {
    const strong = [
      async (id: string) => { await passkey(id); },
      async (id: string) => { await pool.query("UPDATE users SET smart_account = $2 WHERE id = $1", [id, `C${randomUUID().replaceAll("-", "").toUpperCase().replace(/[^A-Z2-7]/g, "A")}`]); },
    ];
    for (const become of strong) {
      const { userId } = await enter(email());
      const hash = await session(userId);
      const next = email();
      // Given while it was enough, and worth nothing by the time it is used.
      await confirm(userId, hash, "CHANGE_EMAIL", targetOf(next), "EMAIL");
      await become(userId);
      await expect(link(userId, hash, next, true)).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
      await expect(confirm(userId, hash, "FIRST_PASSKEY", "", "EMAIL")).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
      await confirm(userId, hash, "CHANGE_EMAIL", targetOf(next), "PASSKEY");
      expect((await link(userId, hash, next, true)).replaced).toMatch(/^sealed:/);
      expect(await methods(userId)).toHaveLength(1);
    }
  });

  it("keeps the last way in, and ends the other sessions when one goes", async () => {
    const mail = email();
    const { userId } = await enter(mail);
    const [here, elsewhere] = [await session(userId), await session(userId)];
    const [only] = await methods(userId);
    await confirm(userId, here, "REMOVE_METHOD", only!.id, "EMAIL");
    await expect(remove(userId, here, only!.id)).rejects.toMatchObject({ code: "LAST_LOGIN_METHOD" });
    const w = wallet();
    await confirm(userId, here, "LINK_WALLET", targetOf(w), "EMAIL");
    await link(userId, here, w);
    await confirm(userId, here, "REMOVE_METHOD", only!.id, "WALLET");
    await remove(userId, here, only!.id);
    const live = await pool.query<{ token_hash: string }>("SELECT token_hash FROM sessions WHERE user_id = $1 AND revoked_at IS NULL", [userId]);
    expect(live.rows.map((r) => r.token_hash)).toEqual([here]);
    expect(elsewhere).not.toBe(here);
    expect((await pool.query("SELECT sealed_email FROM login_methods WHERE id = $1", [only!.id])).rows[0]).toEqual({ sealed_email: null });
    // The address is free again, and belongs to whoever proves it next: not to the old member.
    expect((await enter(mail)).userId).not.toBe(userId);
  });

  it("removes at most one of the last two when both are asked for at once", async () => {
    const { userId } = await enter(email());
    const [one, two] = [await session(userId), await session(userId)];
    const w = wallet();
    await confirm(userId, one, "LINK_WALLET", targetOf(w), "EMAIL");
    await link(userId, one, w);
    const [mail, purse] = await methods(userId);
    await confirm(userId, one, "REMOVE_METHOD", mail!.id, "WALLET");
    await confirm(userId, two, "REMOVE_METHOD", purse!.id, "WALLET");
    await Promise.allSettled([remove(userId, one, mail!.id), remove(userId, two, purse!.id)]);
    expect(await methods(userId)).toHaveLength(1);
  });
});
