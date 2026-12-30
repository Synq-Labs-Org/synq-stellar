/**
 * Opening a draft, for the person who asked and nobody else. Everything is looked at again: the switches, their yes,
 * their membership, the rules in force, and every message, so that the values are worked out from the words as they are
 * now. A message written since may empty a field; it never fills one. It creates, proposes and signs nothing.
 */
import { boundTo, type TextCipher } from "@sync-stellar/assistant/postgres";
import { hear } from "@sync-stellar/assistant/words";
import { byHandAsked, readAction, readRules, shownWords, type RuleField, type RuleSaid, type RulesContext } from "@sync-stellar/assistant/words/drafting";
import { formatAtoms, Refusal } from "@sync-stellar/domain";
import type { Lookups } from "@sync-stellar/assistant/shapes";
import { assistantDraftSchema, uuidSchema, type AssistantDraft, type DraftRuleField } from "@sync-stellar/schemas";
import { must, read, type Coin } from "../tools/kit.ts";
import { AMOUNT_EMPTY, COIN_EMPTY, GONE_SENTENCES, PERSON_EMPTY, RULE_EMPTY } from "./sentences.ts";
import type { DraftRow, DraftSource, DraftStore, ReadMessage } from "./store.ts";
import { groupWorld, mayBeNamed, memberNames, type Ctx } from "./world.ts";

export interface Opening {
  readonly cipher: TextCipher;
  /** The operator's switches as they stand now. */
  readonly drafts: Lookups["drafts"];
}

const notFound = (): Refusal => new Refusal("RESOURCE_NOT_FOUND");
type Gone = Extract<AssistantDraft, { status: "GONE" }>["reason"];
const gone = (row: DraftRow, reason: Gone): AssistantDraft =>
  ({ status: "GONE", ref: row.id, kind: row.kind, groupId: row.groupId, reason, sentence: GONE_SENTENCES[reason] });

const calm = (m: ReadMessage): boolean => !hear(m.text).distress;

/** The asker's question as it stands now, or null when it may no longer be read. */
async function question(store: DraftStore, row: DraftRow, userId: string, cipher: TextCipher): Promise<(RuleSaid & { sourceId: string }) | null> {
  if (row.turnId === null) return null;
  const turn = await store.turn(row.turnId);
  if (!turn) return null;
  if (turn.questionEvent !== null) {
    const [m] = await store.readable(row.groupId!, [turn.questionEvent]);
    return m && m.author === userId && calm(m) ? { ...m, sourceId: m.messageId } : null;
  }
  if (turn.sealed === null) return null;
  const text = cipher.open(turn.sealed, row.turnId, boundTo("ai_turns", userId, row.groupId));
  return hear(text).distress ? null : { messageId: null, sourceId: row.turnId, author: userId, at: turn.askedAt.toISOString(), text };
}

const key = (rule: string, coin: string | null): string => `${rule}|${coin ?? ""}`;
const sameChange = (a: RuleField["change"], b: RuleField["change"]): boolean => JSON.stringify(a) === JSON.stringify(b);

async function rules(ctx: Ctx, store: DraftStore, row: DraftRow, userId: string, opening: Opening): Promise<AssistantDraft> {
  const groupId = row.groupId!;
  const world = await groupWorld(ctx, userId, groupId);
  if ((world.terms?.hash ?? null) !== row.rulesHash) return gone(row, "RULES_CHANGED");
  const names = await memberNames(ctx, userId, groupId);
  const sources = await store.sources(row.id);
  const asked = await question(store, row, userId, opening.cipher);
  const cited = [...new Set(sources.map((s) => s.messageId))].filter((id) => id !== row.turnId);
  const [referenced, chat] = await Promise.all([store.readable(groupId, cited), store.chat(groupId)]);
  const blocked = await store.blocked(userId, [...new Set([...referenced, ...chat].map((m) => m.author))]);
  const mayRead = (m: ReadMessage) => !blocked.has(m.author) && calm(m);

  const read = new Map<string, RuleSaid>(referenced.filter(mayRead).map((m) => [m.messageId, m]));
  if (asked) read.set(asked.sourceId, asked);
  const now = new Map<string, RuleSaid>([...chat.filter(mayRead).map((m) => [m.messageId, m] as const), ...read]);
  const context: RulesContext = { asker: userId, coins: world.coins, periodSeconds: world.periodSeconds, pools: world.pools };
  // Values come from what the card was made of. What has been written since is read only to keep a field empty.
  const then = readRules([...read.values()], context);
  const latest = new Map(readRules([...now.values()], context).map((f) => [key(f.rule, f.coin), f]));
  const missing = (s: DraftSource) => !read.has(s.messageId);

  const fields: DraftRuleField[] = [];
  const changes: NonNullable<RuleField["change"]>[] = [];
  const keys = [...new Set(sources.map((s) => key(s.rule, s.coin || null)))];
  for (const wanted of keys) {
    const [rule, coin] = wanted.split("|") as [RuleField["rule"], Coin | ""];
    const before = then.find((f) => key(f.rule, f.coin) === wanted);
    const after = latest.get(wanted);
    const lost = sources.some((s) => key(s.rule, s.coin || null) === wanted && missing(s));
    const change = !lost && before?.change && after?.change && sameChange(before.change, after.change) ? after.change : null;
    const why = change ? null : lost ? "GONE" : after?.why ?? before?.why ?? "UNSURE";
    if (change) changes.push(change);
    fields.push({
      rule, coin: coin === "" ? null : coin,
      pool: rule === "poolShareBps" && coin !== "" ? world.pools[coin] ?? null : null,
      filled: change !== null, why, sentence: why === null ? null : RULE_EMPTY[why],
      said: (after?.said ?? []).map((s) => ({
        who: s.who, name: names.get(s.author) ?? "a member", at: s.at, words: s.words, offer: s.offer, same: s.same,
      })),
    });
  }
  const first = chat[0];
  return {
    status: "OPEN", kind: "RULES", ref: row.id, groupId, endsAt: row.expiresAt.toISOString(), rulesHash: row.rulesHash,
    read: { messages: chat.length, since: first?.at ?? null }, changes, fields, byHand: asked ? byHandAsked(asked.text) : [],
  };
}

/** Equal marks, as they stand now. Anything else fills nothing. */
async function fromMarks(ctx: Ctx, row: DraftRow, userId: string): Promise<AssistantDraft> {
  const groupId = row.groupId!;
  // Marks are only ever taken on the two coins drafting is offered for.
  const coin = row.marksCoin as "USDC" | "XLM";
  const world = await groupWorld(ctx, userId, groupId);
  if ((world.terms?.hash ?? null) !== row.rulesHash) return gone(row, "RULES_CHANGED");
  if (!ctx.deps.marks) throw notFound();
  const names = await memberNames(ctx, userId, groupId);
  const card = (await must(ctx, () => ctx.deps.marks!.view(groupId, true))).cards.find((c) => c.coin === coin);
  const bps = card?.agreed ? card.marks[0]!.bps : null;
  const why = bps !== null ? null : card ? "DIFFERENT" as const : "GONE" as const;
  const figure = (value: number) => ({ from: "message" as const, rule: "minLiquidBps" as const, coin, bps: value });
  return {
    status: "OPEN", kind: "RULES", ref: row.id, groupId, endsAt: row.expiresAt.toISOString(), rulesHash: row.rulesHash,
    read: { messages: card?.marks.length ?? 0, since: card?.marks[0]?.saidAt.toISOString() ?? null },
    changes: bps === null ? [] : [figure(bps)],
    fields: [{
      rule: "minLiquidBps", coin, pool: null, filled: bps !== null, why, sentence: why === null ? null : RULE_EMPTY[why],
      said: (card?.marks ?? []).map((m) => ({
        who: m.userId === userId ? "YOU" as const : "MEMBER" as const, name: names.get(m.userId) ?? "a member", at: m.saidAt.toISOString(),
        words: shownWords(m.movedAt ? `Moved their mark to ${formatAtoms(BigInt(m.bps), 2)}%. Wrote: ${m.words}` : m.words),
        offer: figure(m.bps), same: m.bps === bps,
      })),
    }],
    byHand: [],
  };
}

async function action(ctx: Ctx, store: DraftStore, row: DraftRow, userId: string, opening: Opening): Promise<AssistantDraft> {
  const asked = await question(store, row, userId, opening.cipher);
  const found = asked ? readAction(asked.text, asked.messageId === null) : null;
  const kind = row.kind as "PAYMENT" | "REQUEST" | "DEPOSIT";
  const reading = found && found.kind === kind ? found : null;
  const coins = kind === "DEPOSIT" ? (await groupWorld(ctx, userId, row.groupId!)).coins : null;
  const lost = asked === null ? "GONE" as const : "UNSURE" as const;
  const empty = <W extends string>(why: W, sentences: Readonly<Record<W, string>>) => ({ filled: false, why, sentence: sentences[why] }) as const;

  const coin = !reading ? empty(lost, COIN_EMPTY)
    : !reading.coin.filled ? empty(reading.coin.why, COIN_EMPTY)
      : coins && !coins.includes(reading.coin.asset) ? empty("UNSURE", COIN_EMPTY) : reading.coin;

  const amount = await (async () => {
    if (!reading) return empty(lost, AMOUNT_EMPTY);
    if (!reading.amount.filled) return empty(reading.amount.why, AMOUNT_EMPTY);
    if (!coin.filled) return empty("NO_COIN", AMOUNT_EMPTY);
    const { words } = reading.amount;
    if (reading.amount.source === "WORDS") return { filled: true, atoms: reading.amount.atoms, words, source: "WORDS", readAt: null } as const;
    const balances = await read(ctx, () => ctx.deps.ports.payments.balances(userId));
    const atoms = balances.ok ? balances.value.account?.balances?.find((b) => b.asset === coin.asset)?.atoms : undefined;
    return atoms === undefined || BigInt(atoms) <= 0n ? empty("NO_BALANCE", AMOUNT_EMPTY)
      : { filled: true, atoms, words, source: "BALANCE", readAt: new Date().toISOString() } as const;
  })();

  // Adding money names nobody, so nothing is looked up for it.
  const person = kind === "DEPOSIT" ? null : await (async () => {
    if (!reading) return empty(lost, PERSON_EMPTY);
    const named = reading.person!;
    if (!named.filled) return empty(named.why, PERSON_EMPTY);
    const user = await must(ctx, () => store.userByName(named.username));
    // The name is looked up again: whoever held it when the card was made must hold it still.
    if (row.person !== null && user?.id !== row.person) return empty("NAME_CHANGED", PERSON_EMPTY);
    if (!user || row.person === null || !(await mayBeNamed(ctx, userId, row.groupId)).has(user.id)
      || (await must(ctx, () => store.blocked(userId, [user.id]))).has(user.id)) return empty("NOT_KNOWN", PERSON_EMPTY);
    const paid = await must(ctx, () => store.lastPaid(userId, user.id));
    return {
      filled: true, userId: user.id, username: named.username, name: user.name, photo: user.photo, words: named.words,
      lastPaidAt: paid?.toISOString() ?? null,
    } as const;
  })();

  const shared = { status: "OPEN", ref: row.id, endsAt: row.expiresAt.toISOString(), question: asked?.text ?? "", coin, amount } as const;
  return kind === "DEPOSIT" ? { ...shared, kind, groupId: row.groupId! } : { ...shared, kind, groupId: row.groupId, person: person! };
}

/** Which of the messages behind a draft may be read, to tell whether one was taken away while it was being opened. */
async function behind(store: DraftStore, row: DraftRow): Promise<string> {
  const ids = [...new Set((await store.sources(row.id)).map((s) => s.messageId))];
  const turn = row.turnId === null ? null : await store.turn(row.turnId);
  const readable = row.groupId === null ? [] : await store.readable(row.groupId, turn?.questionEvent ? [...ids, turn.questionEvent] : ids);
  return [turn === null ? "" : "turn", ...readable.map((m) => m.messageId).sort()].join();
}

export async function openDraft(ctx: Ctx, store: DraftStore, userId: string, ref: string, opening: Opening): Promise<AssistantDraft> {
  const id = uuidSchema.safeParse(ref).data;
  const row = id === undefined ? null : await store.find(id, userId);
  if (!row) throw notFound();
  if (row.groupId !== null) {
    // A former member reads what a stranger reads.
    await ctx.deps.ports.conversation.getGroup(userId, row.groupId).catch(() => { throw notFound(); });
  }
  /** Why nothing may be filled, from the draft and the switches as they are at this moment. */
  const off = async (): Promise<Gone | null> => {
    const current = await store.find(row.id, userId);
    if (!current) return "WITHDRAWN";
    if (current.replaced) return "REPLACED";
    if (current.ended) return "ENDED";
    // A form filled from marks belongs to no turn: it is read by the group, like a group question's.
    const turn = current.turnId === null ? null : await store.turn(current.turnId);
    if (current.turnId !== null && !turn) return "WITHDRAWN";
    const standing = await store.standing(userId, current.groupId, turn === null || turn.questionEvent !== null);
    if (standing !== null) return standing;
    if (!(current.kind === "RULES" ? opening.drafts?.rules : opening.drafts?.actions)) return "SWITCHED_OFF";
    return current.usedAt !== null && current.kind !== "RULES" ? "USED" : null;
  };
  const reason = await off();
  if (reason) return gone(row, reason);

  const work = () => (row.marksCoin !== null ? fromMarks(ctx, row, userId) : row.kind === "RULES" ? rules(ctx, store, row, userId, opening) : action(ctx, store, row, userId, opening));
  const before = await behind(store, row);
  let made = await work();
  // A message erased or a yes taken back while this was being worked out: it is worked out again without it.
  if ((await behind(store, row)) !== before) made = await work();
  const late = await off();
  if (late) return gone(row, late);
  // Last, so that nothing above can spend it: of two tabs one gets the values.
  if (made.status === "OPEN" && made.kind !== "RULES" && !(await store.use(row.id))) {
    // Spent by the other tab, or it ran out or was taken back in this very moment.
    return gone(row, (await off()) ?? "USED");
  }
  return assistantDraftSchema.parse(made);
}
