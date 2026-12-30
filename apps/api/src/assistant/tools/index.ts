/**
 * The tools of Sync's AI: each a thin wrapper on a port or read that a page of the app already uses. Who is asking and
 * which group come from the turn's own record, never from an input. Nothing here moves money, signs or writes.
 */
import { offeredTools, type ToolCall, type ToolResult } from "@sync-stellar/assistant/shapes";
import { Refusal } from "@sync-stellar/domain";
import { fillFromMarks } from "../drafts/marks.ts";
import { openDraft } from "../drafts/open.ts";
import { fillForm } from "../drafts/tool.ts";
import { noteWishes } from "./wishes.ts";
import type { ToolPort, ToolTurn } from "../port.ts";
import { groupHistory } from "./group-history.ts";
import { groupMoney } from "./group-money.ts";
import { groupRules } from "./group-rules.ts";
import { failure, gate, must, ownGate, refuse, wire, type Ctx, type ToolDeps } from "./kit.ts";
import { readForOptions } from "../options.ts";
import { coinFacts, lookBackTool, mood } from "./coins.ts";
import { begin, using } from "./ahead.ts";
import { marketFacts, preview } from "./market.ts";
import { myActivity, myMoney } from "./own.ts";
import { moneyOptions } from "./options.ts";
import { poolFacts } from "./pools.ts";
import { workOut } from "./sums.ts";
import { explain, groupChat, openScreen, whatsAvailable, whoIs } from "./talk.ts";

export type { Contact, ToolDeps } from "./kit.ts";

/** How long the check before reading ahead may take. */
const AHEAD_MS = 3_000;
export type { Passages } from "./passages.ts";

function run(ctx: Ctx, call: ToolCall): Promise<ToolResult> | ToolResult {
  switch (call.name) {
    case "whats_available": return whatsAvailable(ctx, call.input);
    case "explain": return explain(ctx, call.input);
    case "group_money": return groupMoney(ctx, call.input);
    case "group_rules": return groupRules(ctx, call.input);
    case "group_history": return groupHistory(ctx, call.input);
    case "group_chat": return groupChat(ctx, call.input);
    case "market_facts": return marketFacts(ctx, call.input);
    case "my_money": return myMoney(ctx, call.input);
    case "my_activity": return myActivity(ctx, call.input);
    case "who_is": return whoIs(ctx, call.input);
    case "preview": return preview(ctx, call.input);
    case "work_out": return workOut(ctx, call.input);
    case "open_screen": return openScreen(ctx, call.input);
    case "money_options": return moneyOptions(ctx, call.input);
    case "coin_facts": return coinFacts(ctx, call.input);
    case "mood": return mood(ctx, call.input);
    case "look_back": return lookBackTool(ctx, call.input);
    case "pool_facts": return poolFacts(ctx, call.input);
    // Offered only where the operator has switched it on.
    case "draft": return fillForm(ctx, call.input, ctx.deps.drafts);
    case "note_wishes": return noteWishes(ctx, call.input, ctx.deps.marks);
    // The turn's own first look is made elsewhere and is not a tool Claude may call.
    case "context": return refuse("TOOL_UNKNOWN");
  }
}

export function createTools(deps: ToolDeps): ToolPort {
  const wired = wire(deps);
  const through = async (check: typeof gate, turn: ToolTurn, call: ToolCall): Promise<ToolResult> => {
    // The list of this place is the whole of it: a group question has no way to the asker's private reads.
    if (!offeredTools(turn.place, turn.lookups?.cards).includes(call.name)) return refuse("TOOL_UNKNOWN");
    try {
      const ctx = await check(wired, turn);
      return await run(turn.ahead ? { ...ctx, deps: using(wired, turn.ahead) } : ctx, call);
    } catch (error) {
      return failure(error);
    }
  };
  return {
    run: (turn, call) => through(gate, turn, call),
    look: (turn, call) => through(ownGate, turn, call),
    async form(userId, ref, opening) {
      if (!wired.drafts) throw new Refusal("RESOURCE_NOT_FOUND");
      // The routes' own time limit holds; each read here has its own as well.
      return openDraft({ deps: wired, turn: { signal: AbortSignal.timeout(10_000) } }, wired.drafts, userId, ref, opening);
    },
    async fill(userId, groupId, coin, mayFill) {
      const ctx = { deps: wired, turn: { signal: AbortSignal.timeout(10_000) } };
      await must(ctx, () => wired.ports.conversation.getGroup(userId, groupId));
      return fillFromMarks(ctx, userId, groupId, coin, mayFill);
    },
    ahead: (turn) => { void begin(wired, { ...turn, signal: AbortSignal.timeout(AHEAD_MS) }); },
    async options(userId, groupId, coin, signal) {
      const ctx = { deps: wired, turn: { signal } };
      // The group is opened as its own routes open it: a stranger and a former member are refused.
      await must(ctx, () => wired.ports.conversation.getGroup(userId, groupId));
      return readForOptions(ctx, userId, groupId, coin, wired.now?.() ?? new Date());
    },
  };
}
