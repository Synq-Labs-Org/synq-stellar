/**
 * What an option would change, in the words the rules form takes. The type is `RuleChange` of `fillRules` in
 * `apps/web/src/lib/asset-groups-rules.ts`, which refuses any name it does not know: there is none here for a member,
 * the payee, expenses, adding at a price, the period's length, the rules' end or written terms.
 */
import { AGENT_DAYS, type CoinOption } from "@sync-stellar/optimizer";
import type { Coin } from "@sync-stellar/assistant/shapes";
import { z } from "zod";

const from = z.literal("option");
const coin = z.enum(["USDC", "XLM"]);
export const fillChangeSchema = z.union([
  z.strictObject({ rule: z.enum(["maxAction", "maxPeriodSpend", "agentBudget"]), coin, atoms: z.string(), from }),
  z.strictObject({ rule: z.literal("minLiquidBps"), coin, bps: z.int().min(0).max(10_000), from }),
  z.strictObject({ rule: z.literal("poolShareBps"), coin, pool: z.string(), bps: z.int().min(0).max(10_000), from }),
  z.strictObject({ rule: z.literal("agentDays"), days: z.int().min(1).max(366), from }),
]);
export type FillChange = z.infer<typeof fillChangeSchema>;

export function fillChanges(option: CoinOption, of: Coin, pool: string): FillChange[] {
  const changes = option.changes.flatMap((change): FillChange[] => {
    const to = change.to;
    switch (change.field) {
      case "CASH_KEPT_BPS": return [{ rule: "minLiquidBps", coin: of, bps: Number(to), from: "option" }];
      // A share of nothing takes the pool out, which the form does with a share of nothing.
      case "POOL_SHARE_BPS": return [{ rule: "poolShareBps", coin: of, pool, bps: Number(to ?? 0n), from: "option" }];
      case "PER_PERIOD_ATOMS": return [{ rule: "maxPeriodSpend", coin: of, atoms: String(to), from: "option" }];
      case "AT_ONCE_ATOMS": return [{ rule: "maxAction", coin: of, atoms: String(to), from: "option" }];
      case "IN_TOTAL_ATOMS": return [{ rule: "agentBudget", coin: of, atoms: String(to), from: "option" }];
      case "AGENT_ENDS_AT": return [];
    }
  });
  // In days from now, and always: new rules have their own end, and the form would give the agent all of it.
  return [...changes, { rule: "agentDays", days: Number(AGENT_DAYS), from: "option" }];
}
