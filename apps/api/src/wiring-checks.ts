/**
 * Terms are put into force, and a deposit prepared, only while the group's contracts name each other on chain. Ways out
 * never ask.
 */
import type { ChainClient } from "@sync-stellar/chain-stellar";
import { assertWiring, recordedContracts, type Pool, type WasmPins } from "@sync-stellar/ledger";
import type { OperationKind } from "@sync-stellar/schemas";
import type { FundingPort, SponsorPort } from "./ports.ts";

const DEPOSITS: ReadonlySet<string> = new Set<OperationKind>(["DEPOSIT", "REGISTER_INTENT"]);

export function wiringChecks(pool: Pool, client: ChainClient, pins: WasmPins) {
  /** Only for a current member: anyone else is the port's to refuse, with nothing read. */
  async function wired(userId: string, groupId: string): Promise<void> {
    const member = await pool.query("SELECT 1 FROM memberships WHERE group_id::text = $1 AND user_id = $2 AND status = 'ACTIVE'", [groupId, userId]);
    const contracts = member.rowCount ? await recordedContracts(pool, groupId) : null;
    if (contracts) await assertWiring(client, pins, contracts);
  }

  return {
    sponsor: (port: SponsorPort): SponsorPort => ({
      ...port,
      async prepare(userId, request, choice) {
        if (DEPOSITS.has(request.kind)) await wired(userId, request.groupId);
        return port.prepare(userId, request, choice);
      },
      async activate(userId, target, sessionId) {
        await wired(userId, target.groupId);
        return port.activate(userId, target, sessionId);
      },
    }),

    funding: (port: FundingPort): FundingPort => ({
      ...port,
      async createDepositIntent(userId, groupId, input, key) {
        await wired(userId, groupId);
        return port.createDepositIntent(userId, groupId, input, key);
      },
      async burnCalls(userId, intentId) {
        const own = await pool.query<{ group_id: string }>("SELECT group_id FROM deposit_intents WHERE id::text = $1 AND user_id = $2", [intentId, userId]);
        if (own.rows[0]) await wired(userId, own.rows[0].group_id);
        return port.burnCalls(userId, intentId);
      },
    }),
  };
}
