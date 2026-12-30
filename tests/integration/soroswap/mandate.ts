/** A test stand-in for the chain's active mandate, held in the test database so a test can change it. */
import type { DcaPorts } from "../../../packages/dca/src/runner.ts";
import type { MandateView } from "../../../packages/dca/src/schedule.ts";
import type { Pool } from "../../../packages/ledger/src/index.ts";

export function testMandate(pool: Pool): DcaPorts["mandate"] {
  return async () => {
    const { rows } = await pool.query<{ body: Record<string, unknown> }>("SELECT body FROM test_mandate");
    const b = rows[0]?.body;
    return b ? ({ ...b, maxAction: BigInt(b.maxAction as string) } as unknown as MandateView) : null;
  };
}

export async function setMandate(pool: Pool, mandate: MandateView): Promise<void> {
  const body = JSON.stringify(mandate, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v));
  await pool.query("CREATE TABLE IF NOT EXISTS test_mandate (id int PRIMARY KEY, body jsonb NOT NULL)");
  await pool.query("INSERT INTO test_mandate VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET body = $1", [body]);
}
