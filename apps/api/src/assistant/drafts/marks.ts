/**
 * A rules form filled from equal marks, through the same draft the chat fills. It makes a reference and nothing else:
 * the person opens the form, and everybody still signs there.
 */
import type { GroupAsset } from "@sync-stellar/schemas";
import { must, Stop } from "../tools/kit.ts";
import { groupWorld, type Ctx } from "./world.ts";

export type Filled = { readonly ref: string; readonly reason: null } | { readonly ref: null; readonly reason: "OFF" | "CHANGED" };
const no = (reason: "OFF" | "CHANGED"): Filled => ({ ref: null, reason });

export async function fillFromMarks(ctx: Ctx, userId: string, groupId: string, coin: GroupAsset, mayFill: boolean): Promise<Filled> {
  const { drafts, marks } = ctx.deps;
  if (!mayFill || !drafts || !marks) return no("OFF");
  if (await must(ctx, () => drafts.standing(userId, groupId, true)) !== null) return no("OFF");
  const card = (await must(ctx, () => marks.view(groupId, true))).cards.find((c) => c.coin === coin);
  if (!card?.agreed) return no("CHANGED");
  let hash: string | null;
  try {
    hash = (await groupWorld(ctx, userId, groupId)).terms?.hash ?? null;
  } catch (error) {
    if (error instanceof Stop) return no("OFF");
    throw error;
  }
  const made = await must(ctx, () => drafts.make({
    turnId: null, marksCoin: coin, owner: userId, groupId, kind: "RULES", rulesHash: hash, person: null,
    sources: card.marks.map((m) => ({ messageId: m.messageId, rule: "minLiquidBps" as const, coin })),
  }));
  return { ref: made.id, reason: null };
}
