/**
 * The names of one turn: every person, message, fact, wish, passage and draft that Claude is given gets one, with a
 * random part that is new for each turn. The tools of a turn use the same book as its first pack, and the check and
 * the end check read from it what Claude really saw.
 */
import { makeRef, type CheckContext, type DraftRef, type Fact, type FactRef, type MessageRef, type PassageRef, type PersonRef, type TurnKind, type TurnSalt, type WishRef } from "../shapes/index.ts";

/** A fact before it has its name. */
export type Unnamed = Fact extends infer F ? (F extends Fact ? Omit<F, "ref"> : never) : never;

export function createTurnNames(salt: TurnSalt) {
  const persons = new Map<string, PersonRef>();
  const messages = new Map<MessageRef, { readonly id: string; readonly author: PersonRef }>();
  const messageRefs = new Map<string, MessageRef>();
  const facts = new Map<FactRef, Fact>();
  const passages = new Map<PassageRef, string>();
  const wishes = new Map<WishRef, { readonly id: string; readonly owner: PersonRef }>();
  const drafts = new Map<DraftRef, string>();

  const person = (userId: string): PersonRef => {
    let ref = persons.get(userId);
    if (ref === undefined) persons.set(userId, (ref = makeRef("PERSON", salt, persons.size)));
    return ref;
  };
  return {
    salt, person, persons, messages, facts, passages, wishes, drafts,
    /** Only for a message whose words are handed to Claude: the end check covers exactly these. */
    message(id: string, authorId: string): MessageRef {
      let ref = messageRefs.get(id);
      if (ref === undefined) {
        ref = makeRef("MESSAGE", salt, messages.size);
        messageRefs.set(id, ref);
        messages.set(ref, { id, author: person(authorId) });
      }
      return ref;
    },
    fact(fact: Unnamed): Fact {
      const named: Fact = { ...fact, ref: makeRef("FACT", salt, facts.size) };
      facts.set(named.ref, named);
      return named;
    },
    wish(id: string, ownerId: string): WishRef {
      const ref = makeRef("WISH", salt, wishes.size);
      wishes.set(ref, { id, owner: person(ownerId) });
      return ref;
    },
    passage(id: string): PassageRef {
      const ref = makeRef("PASSAGE", salt, passages.size);
      passages.set(ref, id);
      return ref;
    },
    draft(id: string): DraftRef {
      const ref = makeRef("DRAFT", salt, drafts.size);
      drafts.set(ref, id);
      return ref;
    },
    /** With whose each wish is, which the frozen context leaves out. */
    checkContext(kind: Exclude<TurnKind, "UNDERSTAND">, askerId: string): CheckContext & { readonly asker: PersonRef; readonly wishOwners: ReadonlyMap<string, PersonRef> } {
      return {
        asker: person(askerId), wishOwners: new Map([...wishes].map(([ref, w]) => [ref, w.owner])),
        kind, salt, facts,
        messages: new Map([...messages].map(([ref, m]) => [ref, m.author])),
        passages: new Set(passages.keys()), wishes: new Set(wishes.keys()), drafts: new Set(drafts.keys()),
      };
    },
  };
}
export type TurnNames = ReturnType<typeof createTurnNames>;
