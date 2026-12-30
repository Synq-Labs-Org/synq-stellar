/** What goes into the pack for one claimed turn: only what the reads of this turn hand out. */
import { shownAnswerSchema, WISH_TOPICS, type ShownAnswer } from "@sync-stellar/assistant/shapes";
import { buildPack, type PackInput, type Packed, type TalkPart } from "@sync-stellar/assistant/pack";
import type { CaughtUp, ClaimedTurn, EarlierTurn, Reads, Wish } from "@sync-stellar/assistant/postgres";
import { ASSETS } from "@sync-stellar/registry";
import type { Store } from "./store.ts";

export interface Gathered {
  /** The asker's own words as written. */
  readonly question: string;
  readonly packed: Packed;
  readonly catchUp: ShownAnswer["catchUp"];
}

const CATCH_ME_UP = "Catch me up.";
const ASSET_IDS = Object.fromEntries(ASSETS.map((asset) => [asset.symbol, asset.id]));

/** An earlier answer as our words only: no figure, no quote and no name. */
function talkParts(stored: string): TalkPart[] {
  let value: unknown;
  try { value = JSON.parse(stored); } catch { return []; }
  const answer = shownAnswerSchema.safeParse(value);
  if (!answer.success) return [];
  return answer.data.blocks.flatMap((block) => block.kind !== "SENTENCE" ? [] : block.parts.map((part): TalkPart =>
    part.kind === "FACT" ? { kind: "FIGURE" } : { kind: "TEXT", text: part.kind === "PERSON" ? "a member" : part.text }));
}

const talkOf = (earlier: readonly EarlierTurn[]) => [...earlier].reverse().map((turn) => ({
  askerId: turn.asker, at: turn.askedAt.toISOString(), question: turn.question, answer: talkParts(turn.answer),
}));

const wishesOf = (wishes: readonly Wish[]) => wishes.flatMap((wish) => {
  const topic = WISH_TOPICS.find((known) => known === wish.topic);
  return topic === undefined ? [] : [{ id: wish.id, ownerId: wish.owner, topic, words: wish.text }];
});

/** Null when the turn may no longer read its question. */
export async function gather(deps: { reads: Reads; store: Store }, turn: ClaimedTurn, fits: PackInput["fits"]): Promise<Gathered | null> {
  const { reads } = deps;
  if (turn.kind === "UNDERSTAND") return null;
  const aboutGroup = turn.groupId !== null;
  const asked = turn.kind === "CATCH_UP" ? null : await reads.question(turn.id);
  if (turn.kind !== "CATCH_UP" && !asked) return null;
  const question = asked?.text ?? CATCH_ME_UP;

  const caught = turn.kind === "CATCH_UP" ? await reads.catchUp(turn.id) : null;
  if (turn.kind === "CATCH_UP" && !caught) return null;
  const members = aboutGroup ? await reads.members(turn.id) : [];
  const messages = caught ? caught.messages : aboutGroup ? [...await reads.recentChat(turn.id)].reverse() : [];
  const unread = members.filter((member) => member.readSince === null).length;
  const mayNotRead = caught
    ? { members: unread, messages: caught.mayNotRead }
    : { members: unread, messages: turn.groupId === null ? 0 : await deps.store.unreadBeside(turn.groupId, turn.asker, messages.map((m) => m.id), asked?.messageId ?? null) };
  const packed = buildPack({
      now: new Date().toISOString(), kind: turn.kind, aboutGroup, askerId: turn.asker, question,
      members: members.map((member) => ({ userId: member.userId, username: member.username ?? "", reads: member.readSince !== null })),
      messages: messages.map((m) => ({ id: m.id, authorId: m.author, at: m.at.toISOString(), text: m.text })),
      mayNotRead,
      wishes: wishesOf(await reads.wishes(turn.id)),
      talk: talkOf(await reads.talk(turn.id)),
      assets: ASSET_IDS,
      fits,
  });
  // Told as far back as what is sent, not as what was read.
  const catchUp = caught && packed.ok ? catchUpOf(caught, caught.messages.length - packed.pack.messages) : null;

  return { question, catchUp, packed };
}

/** `left` is how many of the oldest messages did not fit. */
function catchUpOf(caught: CaughtUp, left: number): NonNullable<ShownAnswer["catchUp"]> {
  const read = caught.read - left;
  return {
    from: left === 0 ? caught.from : caught.messages[left]?.at.toISOString() ?? caught.to,
    to: caught.to, read, mayNotRead: caught.mayNotRead, mostUnread: left === 0 ? caught.mostUnread : caught.mayNotRead > read,
  };
}
