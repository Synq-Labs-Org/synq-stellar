/**
 * LOCAL_UNIT chain stand-in kept in the test database so it survives a killed worker. `fixture_sends` has no unique
 * key on purpose: a second send for one slot would show up as a second row.
 */
import { createHash } from "node:crypto";
import type { Checkpoint } from "../../../packages/chain-stellar/src/index.ts";
import type { DcaPorts, ExecutionView } from "../../../packages/dca/src/runner.ts";
import { withAdvisoryLock } from "../../../packages/ledger/src/db.ts";
import type { Pool } from "../../../packages/ledger/src/index.ts";
import { testMandate } from "./mandate.ts";

export async function prepareFixtureChain(pool: Pool): Promise<void> {
  await pool.query("CREATE TABLE fixture_sends (id serial, action_key text NOT NULL, amount numeric NOT NULL)");
}

export function fixturePorts(pool: Pool, hit: (point: Checkpoint) => void = () => {}): DcaPorts {
  const view = async (actionKey: string): Promise<ExecutionView | null> => {
    const { rows } = await pool.query<{ amount: string }>("SELECT amount::text FROM fixture_sends WHERE action_key = $1", [actionKey]);
    return rows[0]
      ? { state: "FILLED", txHash: createHash("sha256").update(actionKey).digest("hex"), received: BigInt(rows[0].amount) * 4n }
      : null;
  };
  return {
    mandate: testMandate(pool),
    quote: async (s) => ({ amount: s.amountPerSlot, minOut: s.amountPerSlot * 3n, minEffect: s.amountPerSlot - 1n }),
    find: view,
    drop: async (_key, reason) => ({ state: "FAILED", txHash: null, reason }),
    async submit(action) {
      // Check and send under one lock, as the pipeline's sequence lane does.
      const sent = await withAdvisoryLock(pool, `fixture:${action.actionKey}`, async () => {
        if (await view(action.actionKey)) return false;
        await pool.query("INSERT INTO fixture_sends (action_key, amount) VALUES ($1, $2)", [action.actionKey, action.amount.toString()]);
        return true;
      });
      if (sent) hit("after_send");
      return (await view(action.actionKey))!;
    },
  };
}
