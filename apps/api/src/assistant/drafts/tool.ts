/**
 * The draft tool. The model says what kind of thing is asked for and nothing more; code reads the question and, for
 * rules, the chat, and makes one card. What is stored is where the values came from. Nothing is created or proposed.
 */
import { makeCard, type CardDraft } from "@sync-stellar/assistant/check";
import { CARD_TITLES, cardForModel, mayAddCard, type ToolInput, type ToolResult } from "@sync-stellar/assistant/shapes";
import { asksRules, asksSwap, byHandAsked, readAction, readRules, shownWords, statedRules, type ActionRead, type RuleField, type RuleSaid } from "@sync-stellar/assistant/words/drafting";
import { formatAtoms } from "@sync-stellar/domain";
import type { DraftRuleChange } from "@sync-stellar/schemas";
import { amount, MOST_CARDS, must, refuse, Stop, type Ctx } from "../tools/kit.ts";
import { AMOUNT_EMPTY, COIN_EMPTY, PERSON_EMPTY, RULE_EMPTY } from "./sentences.ts";
import type { DraftSource, DraftStore, NewDraft } from "./store.ts";
import { groupWorld, mayBeNamed, memberNames, type GroupWorld } from "./world.ts";

export const NOT_A_RULE = "What people say in the chat is not a rule and signs nothing.";
export const NO_SWAPS = "Swapping is not available in this test version of Sync.";

type Body = Extract<CardDraft, { type: "DRAFT" }>["body"];
type Row = Body["rows"][number];

/** A line of a card holds no more. */
const fit = (text: string): string => shownWords(text, 240);
const day = (at: string): string => new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const percent = (bps: number): string => `${formatAtoms(BigInt(bps), 2)}%`;
const days = (n: number): string => `${n} day${n === 1 ? "" : "s"}`;

/* ---- rules ---- */

function label(field: RuleField, world: GroupWorld): string {
  const coin = field.coin === null ? "" : ` (${field.coin})`;
  const period = world.periodSeconds === 86_400 ? "In a day" : world.periodSeconds === 604_800 ? "In a week" : "In a period";
  const names = {
    minLiquidBps: "Cash kept", poolShareBps: "Most lent to the pool", maxAction: "Most at once", maxPeriodSpend: period,
    agentBudget: "In total", agentDays: "The agent may act for",
  } as const;
  return `${names[field.rule]}${coin}`;
}

/** What is in force now, as the card says it, or null where nothing is signed. */
function inForce(change: DraftRuleChange, world: GroupWorld, now: Date): string | null {
  const terms = world.terms;
  if (!terms) return null;
  if (change.rule === "agentDays") return days(Math.max(0, Math.floor((Date.parse(terms.agentExpiresAt) - now.getTime()) / 86_400_000)));
  if (change.rule === "poolShareBps") return percent(terms.pools.find((p) => p.pool === change.pool && p.asset === change.coin)?.maxExposureBps ?? 0);
  const limits = terms.limits[change.coin]!;
  if (change.rule === "minLiquidBps") return percent(limits.minLiquidBps);
  const atoms = { maxAction: limits.maxActionAtoms, maxPeriodSpend: limits.maxPeriodSpendAtoms, agentBudget: limits.agentBudgetAtoms }[change.rule];
  return amount(atoms, change.coin);
}

const written = (change: DraftRuleChange): string =>
  change.rule === "agentDays" ? days(change.days) : "bps" in change ? percent(change.bps) : amount(change.atoms, change.coin);

function ruleRows(fields: readonly RuleField[], names: ReadonlyMap<string, string>, world: GroupWorld, now: Date): Row[] {
  const rows: Row[] = [];
  for (const field of fields) {
    const current = field.change === null ? null : inForce(field.change, world, now);
    const next = field.change === null ? null : written(field.change);
    // Only what would change is listed; a field left empty is listed so that it is seen to be left.
    if (next !== null && next === current) continue;
    // Every figure that keeps a field empty stands there, then the asker's own.
    const shown = [...field.said].sort((a, b) => Number(a.same) - Number(b.same)).slice(0, field.why === null ? 6 : 5);
    const said = shown.map((s) => fit(`${s.who === "YOU" ? "You" : names.get(s.author) ?? "a member"}, ${day(s.at)}: “${s.words}”`));
    if (field.why !== null) said.push(RULE_EMPTY[field.why]);
    rows.push({ label: label(field, world), now: current, next, said });
  }
  return rows.slice(0, 12);
}

async function rulesCard(ctx: Ctx, store: DraftStore): Promise<ToolResult> {
  const { turn, userId } = ctx;
  const groupId = ctx.groupId;
  if (groupId === null || !turn.lookups?.drafts?.rules) throw new Stop("NOT_OFFERED");
  const question = await must(ctx, () => turn.reads.question(turn.id));
  if (!question || !asksRules(question.text)) throw new Stop("NOT_YOUR_WORDS");
  const world = await groupWorld(ctx, userId, groupId);
  const names = await memberNames(ctx, userId, groupId);
  const chat = await must(ctx, () => turn.reads.draftChat(turn.id));
  const said: RuleSaid[] = [
    ...chat.map((m) => ({ messageId: m.id, author: m.author, at: m.at.toISOString(), text: m.text })),
    { messageId: question.messageId, author: userId, at: ctx.now.toISOString(), text: question.text },
  ];
  const fields = readRules(said, { asker: userId, coins: world.coins, periodSeconds: world.periodSeconds, pools: world.pools });
  const rows = ruleRows(fields, names, world, ctx.now);
  // A private question is no message of the chat: the turn stands for it.
  const sources: DraftSource[] = fields.flatMap((f) => f.said.map((s) => ({ messageId: s.messageId ?? turn.id, rule: f.rule, coin: f.coin ?? "" as const })));
  const notes = [NOT_A_RULE, ...byHandAsked(question.text)];
  // A limit asked for in a coin the group does not hold makes no row, so it is said instead.
  const others = said.some((s) => s.author === userId && statedRules(s.text)?.some((r) => r.coin !== null && !world.coins.includes(r.coin)));
  if (others) notes.push(`This group holds ${world.coins.join(" and ")} only.`);
  if (rows.length === 0) notes.unshift(fields.length === 0 ? "No figure for a rule was found in what you and the others wrote." : "What was written is what the rules already say.");
  const first = chat[0];
  return finish(ctx, store, rows.length === 0 ? null : {
    turnId: turn.id, owner: userId, groupId, kind: "RULES", rulesHash: world.terms?.hash ?? null, person: null, sources,
  }, {
    what: "RULES", only: null, rows, notes: notes.slice(0, 10),
    read: first ? `Read ${chat.length} message${chat.length === 1 ? "" : "s"} since ${day(first.at.toISOString())}.` : "No earlier message of the chat could be read.",
  }, CARD_TITLES.DRAFT[0], { words: "The group's chat and your question", oneSource: false });
}

/* ---- actions ---- */

const TITLES = { PAYMENT: CARD_TITLES.DRAFT[1], REQUEST: CARD_TITLES.DRAFT[2], DEPOSIT: CARD_TITLES.DRAFT[3] } as const;
const youWrote = (words: string): string => fit(`you wrote “${words}”`);

async function actionCard(ctx: Ctx, store: DraftStore): Promise<ToolResult> {
  const { turn, userId, groupId } = ctx;
  if (!turn.lookups?.drafts?.actions) throw new Stop("NOT_OFFERED");
  const question = await must(ctx, () => turn.reads.question(turn.id));
  const read: ActionRead | null = question ? readAction(question.text, turn.place !== "GROUP") : null;
  if (!question || !read) throw new Stop("NOT_YOUR_WORDS");
  let coins: readonly string[] | null = null;
  if (read.kind === "DEPOSIT") {
    if (groupId === null) throw new Stop("NOT_OFFERED");
    coins = (await groupWorld(ctx, userId, groupId)).coins;
  }
  const rows: Row[] = [];
  let person: string | null = null;
  if (read.person !== null) {
    let next: string | null = null;
    let line: string;
    if (read.person.filled) {
      const named = await must(ctx, () => store.userByName(read.person!.filled ? read.person!.username : ""));
      const allowed = named && (await mayBeNamed(ctx, userId, groupId)).has(named.id) && !(await must(ctx, () => store.blocked(userId, [named.id]))).has(named.id);
      if (named && allowed) {
        person = named.id;
        next = `@${read.person.username}`;
        line = youWrote(read.person.words);
      } else line = PERSON_EMPTY.NOT_KNOWN;
    } else line = PERSON_EMPTY[read.person.why];
    rows.push({ label: read.kind === "REQUEST" ? "From" : "To", now: null, next, said: [line] });
  }
  const coin = read.coin.filled && (coins === null || coins.includes(read.coin.asset)) ? read.coin : null;
  rows.push({ label: "Coin", now: null, next: coin?.asset ?? null, said: [coin ? youWrote(coin.words) : COIN_EMPTY[read.coin.filled ? "UNSURE" : read.coin.why]] });
  const figure = read.amount.filled && coin ? read.amount : null;
  rows.push({
    label: "Amount", now: null,
    // A balance is never shown here: everybody in a group may see a card.
    next: figure === null ? null : figure.source === "WORDS" ? amount(figure.atoms, coin!.asset) : `All of your ${coin!.asset}`,
    said: [figure ? youWrote(figure.words) : AMOUNT_EMPTY[read.amount.filled ? "NO_COIN" : read.amount.why]],
  });
  // A group sees a public answer, so it says whose form this is.
  const who = turn.place === "GROUP" && groupId !== null ? (await memberNames(ctx, userId, groupId)).get(userId) ?? "the person who asked" : "you";
  return finish(ctx, store, {
    turnId: turn.id, owner: userId, groupId, kind: read.kind, rulesHash: null, person,
    sources: [{ messageId: question.messageId ?? turn.id, rule: "", coin: "" }],
  }, {
    what: read.kind, only: fit(`Only ${who} can open this`), rows, read: null,
    notes: [read.kind === "REQUEST" ? "Nothing has been asked yet. You check the form and send it yourself. Asking moves no money."
      : "Nothing has been sent or created. You check the form and sign it yourself."],
  }, TITLES[read.kind], { words: "Your question", oneSource: true });
}

async function swapCard(ctx: Ctx, store: DraftStore): Promise<ToolResult> {
  if (!ctx.turn.lookups?.drafts?.actions) throw new Stop("NOT_OFFERED");
  if (!asksSwap(ctx.turn.question)) throw new Stop("NOT_YOUR_WORDS");
  return finish(ctx, store, null, { what: "SWAP", only: null, rows: [], read: null, notes: [NO_SWAPS] }, CARD_TITLES.DRAFT[4],
    { words: "This version of Sync", oneSource: true });
}

/* ---- the card ---- */

async function finish(
  ctx: Ctx, store: DraftStore, draft: NewDraft | null, body: Omit<Body, "open">,
  title: Extract<CardDraft, { type: "DRAFT" }>["title"], source: { words: string; oneSource: boolean },
): Promise<ToolResult> {
  const cards = ctx.turn.cards!;
  // The signal is looked at before anything is stored: a call that ran out of time ends no older draft.
  if (ctx.turn.signal.aborted) throw new Stop("READ_UNAVAILABLE");
  const made = draft === null ? null : await must(ctx, () => store.make(draft));
  const card = makeCard({
    type: "DRAFT", net: "Test money", title, source: { ...source, at: ctx.now.toISOString() }, body: { ...body, open: made?.id ?? null },
  }, ctx.turn.names.salt, cards.size);
  cards.set(card.ref, card);
  return { ok: true, facts: [], messages: [], passages: [], people: [], draft: null, cards: [cardForModel(card)], more: false };
}

export async function fillForm(ctx: Ctx, input: ToolInput<"draft">, store: DraftStore | undefined): Promise<ToolResult> {
  const cards = ctx.turn.cards;
  if (!cards) return refuse("NOT_OFFERED");
  if (!store) return refuse("NOT_SET_UP");
  // One form an answer: a second would end the first.
  if ([...cards.values()].some((card) => card.type === "DRAFT")) return refuse("DRAFT_LIMIT");
  // Never beside the mood, and no more cards than one answer shows.
  if (cards.size >= MOST_CARDS || !mayAddCard([...cards.values()].map((card) => card.type), "DRAFT")) return refuse("NOT_OFFERED");
  if (input.kind === "RULES") return rulesCard(ctx, store);
  return input.kind === "SWAP" ? swapCard(ctx, store) : actionCard(ctx, store);
}
