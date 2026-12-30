/** 0023 on the old schema with rows in it, with and without the migrations between. */
import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { emptyDatabase, MIGRATIONS, NETWORK, person, sql } from "../../requests/test/fixtures.ts";

const all = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort();
const MINE = "0023_invoices.sql";

describe("the invoice migration", () => {
  it("only adds, over rows that exist, before or after its neighbours", async () => {
    for (const before of [all.filter((f) => f < "0019"), all.filter((f) => f < "0023")]) {
      const db = await emptyDatabase();
      try {
        for (const file of before) await db.pool.query(sql(file));
        const user = await person(db.pool);
        const columns = "SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = 'public' ORDER BY 1, 2";
        const old = (await db.pool.query(columns)).rows;
        await db.pool.query(`BEGIN;\n${sql(MINE)}\nCOMMIT;`);
        const now = (await db.pool.query(columns)).rows.filter((r) => !/^(business|invoice)/.test(r.table_name));
        expect(now).toEqual(old);
        expect((await db.pool.query("SELECT network_id FROM users WHERE id = $1", [user])).rows).toEqual([{ network_id: NETWORK }]);
        for (const file of all.filter((f) => !before.includes(f) && f !== MINE)) await db.pool.query(sql(file));
      } finally {
        await db.drop();
      }
    }
  }, 180_000);
});
