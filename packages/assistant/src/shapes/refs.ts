/**
 * Names that stand for something in one turn: a fact, a message, a wish, a help passage, a person, a draft.
 * `<letter>_<salt>_<number in letters>`. The salt is new and random for each turn, so a typed text cannot guess a
 * name. Salt and number use consonants only, so a name holds no digit and no number word: the number check can tell
 * a name from a figure.
 */
import { z } from "zod";

const ALPHABET = "bcdfghjklmnpqrstvwxz";
export const SALT_LENGTH = 8;

export const REF_KINDS = { FACT: "f", MESSAGE: "c", WISH: "w", PASSAGE: "h", PERSON: "m", DRAFT: "d", CARD: "k" } as const;
export type RefKind = keyof typeof REF_KINDS;

declare const brand: unique symbol;
export type TurnSalt = string & { readonly [brand]: "salt" };
export type Ref<K extends RefKind> = string & { readonly [brand]: K };
export type FactRef = Ref<"FACT">;
export type MessageRef = Ref<"MESSAGE">;
export type WishRef = Ref<"WISH">;
export type PassageRef = Ref<"PASSAGE">;
export type PersonRef = Ref<"PERSON">;
export type DraftRef = Ref<"DRAFT">;
export type CardRef = Ref<"CARD">;

/** Random bytes come from the platform unless a test gives its own. */
export function newTurnSalt(random: (bytes: Uint8Array) => unknown = (b) => globalThis.crypto.getRandomValues(b)): TurnSalt {
  let salt = "";
  const bytes = new Uint8Array(SALT_LENGTH * 2);
  while (salt.length < SALT_LENGTH) {
    random(bytes);
    // Values from 240 up are dropped so that every letter is equally likely.
    for (const byte of bytes) if (byte < 240 && salt.length < SALT_LENGTH) salt += ALPHABET[byte % ALPHABET.length];
  }
  return salt as TurnSalt;
}

export function makeRef<K extends RefKind>(kind: K, salt: TurnSalt, index: number): Ref<K> {
  if (!Number.isInteger(index) || index < 0 || index >= ALPHABET.length ** 4) throw new RangeError("ref index");
  let rest = index;
  let letters = "";
  do { letters = ALPHABET[rest % ALPHABET.length] + letters; rest = Math.floor(rest / ALPHABET.length); } while (rest > 0);
  return `${REF_KINDS[kind]}_${salt}_${letters}` as Ref<K>;
}

const body = `_[${ALPHABET}]{${SALT_LENGTH}}_[${ALPHABET}]{1,4}`;
const refSchema = <K extends RefKind>(kind: K) =>
  z.string().regex(new RegExp(`^${REF_KINDS[kind]}${body}$`)) as unknown as z.ZodType<Ref<K>, Ref<K>>;

/** "" for none. A plain string with a pattern, since every union in a tool input counts against a small limit. */
const refOrEmpty = <K extends RefKind>(kind: K) =>
  z.string().regex(new RegExp(`^(${REF_KINDS[kind]}${body})?$`)) as unknown as z.ZodType<Ref<K> | "", Ref<K> | "">;
export const factRefOrEmpty = refOrEmpty("FACT");
export const messageRefOrEmpty = refOrEmpty("MESSAGE");
export const draftRefOrEmpty = refOrEmpty("DRAFT");

export const factRefSchema = refSchema("FACT");
export const messageRefSchema = refSchema("MESSAGE");
export const wishRefSchema = refSchema("WISH");
export const passageRefSchema = refSchema("PASSAGE");
export const personRefSchema = refSchema("PERSON");
export const draftRefSchema = refSchema("DRAFT");
export const cardRefSchema = refSchema("CARD");

/** A ref of this turn. A well formed ref of another turn is a different thing and is refused. */
export const isOfTurn = (ref: string, salt: TurnSalt): boolean => ref.split("_")[1] === salt;

/** What code replaces in a sentence: a fact by its printed form, a person by their name. */
export const SLOT_PATTERN = new RegExp(`\\{\\{([fm]${body})\\}\\}`, "g");
export const slot = (ref: FactRef | PersonRef): string => `{{${ref}}}`;
/**
 * Anything that looks like one of our names, with or without braces and in either case. Text typed by people has
 * these made harmless before it is sent.
 */
export const NAME_LIKE_PATTERN = new RegExp(`\\{\\{|\\}\\}|[fcwhmdk]${body}`, "gi");
