/** Revoking an invite link while one is being made leaves no live link. Real Postgres. */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createInviteLink, getInviteLink, revokeInviteLink } from "../../../packages/conversation/src/index.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
beforeAll(async () => {
  db = await temporaryDatabase();
  // Holds a new link's transaction open after it has ended the old ones, long enough for a revoke to arrive.
  await db.pool.query("CREATE FUNCTION slow_link() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(1); RETURN NEW; END $$");
  await db.pool.query("CREATE TRIGGER slow_link BEFORE INSERT ON invite_links FOR EACH ROW EXECUTE FUNCTION slow_link()");
});
afterAll(async () => { await db.drop(); });

const sleeping = async () => {
  for (let i = 0; i < 200; i++) {
    if ((await db.pool.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'PgSleep'")).rowCount) return;
    await new Promise((done) => setTimeout(done, 5));
  }
  throw new Error("the link was never being made");
};

describe("invite link revocation", () => {
  it("ends the link that is being made as it arrives", async () => {
    const owner = randomUUID();
    await db.pool.query("INSERT INTO users (id, display_name, network_id) VALUES ($1, 'fixture', $2)", [owner, "a".repeat(64)]);
    const making = createInviteLink(db.pool, owner);
    await sleeping();
    await Promise.all([making, revokeInviteLink(db.pool, owner)]);
    expect(await getInviteLink(db.pool, owner)).toEqual({ link: null });
  });
});
