/**
 * What a form needs besides words: the group's signed rules and coins, its members, and the asker's contacts. Read with
 * the services the pages themselves use, as the asker.
 */
import { stripUnseen } from "@sync-stellar/assistant/clean";
import type { RulesContext } from "@sync-stellar/assistant/words/drafting";
import type { AssetTermsDto, GroupAsset } from "@sync-stellar/schemas";
import { must, Stop, type Reader, type Wired } from "../tools/kit.ts";

/** The period the rules form offers where no rules are signed. */
const FORM_PERIOD_SECONDS = 86_400;

export type Ctx = Reader & { readonly deps: Wired };

export interface GroupWorld {
  readonly coins: readonly GroupAsset[];
  readonly terms: AssetTermsDto | null;
  readonly periodSeconds: number;
  /** The one reviewed pool of each coin; null where there is none or more than one. */
  readonly pools: RulesContext["pools"];
}

/** For a group that holds coins. Any other group has no such rules form: refused. */
export async function groupWorld(ctx: Ctx, userId: string, groupId: string): Promise<GroupWorld> {
  const { assetGroups } = ctx.deps.ports;
  if (!(await must(ctx, () => assetGroups.holds(groupId)))) throw new Stop("NOT_OFFERED");
  const service = assetGroups.service;
  if (!service) throw new Stop("NOT_SET_UP");
  const [view, terms, reviewed] = await Promise.all([
    must(ctx, () => service.view(userId, groupId)),
    must(ctx, () => service.terms(userId, groupId)),
    must(ctx, () => service.reviewedPools(userId, groupId)),
  ]);
  if (view.mode === null) throw new Stop("NOT_SET_UP");
  const coins: readonly GroupAsset[] = view.mode === "MIXED" ? ["USDC", "XLM"] : view.mode === "USDC_ONLY" ? ["USDC"] : ["XLM"];
  const pools: Partial<Record<GroupAsset, string | null>> = {};
  for (const coin of coins) {
    const listed = reviewed.coins.find((c) => c.asset === coin)?.pools ?? [];
    pools[coin] = listed.length === 1 ? listed[0]!.pool : null;
  }
  return { coins, terms: terms.active, periodSeconds: terms.active?.periodSeconds ?? FORM_PERIOD_SECONDS, pools };
}

const oneLine = (name: string): string => [...stripUnseen(name).replace(/\s+/g, " ").trim()].slice(0, 40).join("") || "a member";

/** The names of the group's members, another person's text each: one visible line. */
export async function memberNames(ctx: Ctx, userId: string, groupId: string): Promise<Map<string, string>> {
  const members = await must(ctx, () => ctx.deps.ports.conversation.listMembers(userId, groupId));
  return new Map(members.map((m) => [m.userId, oneLine(m.displayName)]));
}

/** Whom a username may stand for in a form: a contact of the asker, or a member of the group asked about. */
export async function mayBeNamed(ctx: Ctx, userId: string, groupId: string | null): Promise<Set<string>> {
  const { contacts } = await must(ctx, () => ctx.deps.people(userId));
  const known = new Set(contacts.map((c) => c.userId));
  if (groupId !== null) for (const id of (await memberNames(ctx, userId, groupId)).keys()) known.add(id);
  known.delete(userId);
  return known;
}
