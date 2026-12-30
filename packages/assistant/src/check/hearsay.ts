/**
 * What comes from the chat is said as somebody's words. A sentence with a message or another person's wish among its
 * sources begins with who said it, in one of a few forms, whatever else it names as a source.
 */
import type { CheckContext, Fact } from "../shapes/index.ts";

/** The frozen context does not say whose a wish is or hold message text. Without them, wishes count as another's and stretch quotes fail closed. */
export interface CheckInput extends CheckContext {
  readonly asker?: string;
  readonly wishOwners?: ReadonlyMap<string, string>;
  readonly messageTexts?: ReadonlyMap<string, string>;
}

/** Somebody's words: a message, or a wish that is not the asker's own. */
export const isHearsay = (ref: string, context: CheckInput): boolean =>
  ref.startsWith("c_") || (ref.startsWith("w_") && (context.asker === undefined || context.wishOwners?.get(ref) !== context.asker));

/** Who wrote a source: the author of a message, the owner of a wish. */
export const saidBy = (ref: string, context: CheckInput): string | undefined => context.messages.get(ref) ?? context.wishOwners?.get(ref);

const PERSON = String.raw`\{\{m_[a-z]+_[a-z]+\}\}`;
const REPORT_VERB = /\b(wrote|writes|said|says|asked|asks|wants|would like|mentioned|mentions|agreed|agrees|promised|promises|offered|offers|told|thinks)\b/i;

/** "Ravi wrote", "Ravi and Ana agreed": words given to people, wherever in the sentence. */
const GIVEN = new RegExp(`(${PERSON})(?: and (${PERSON}))?(?: also)? (wrote|writes|said|says|asked|asks|wants|would like|mentioned|mentions|agreed|agrees|promised|promises|offered|offers|told|thinks|confirmed|confirms)(?![\\p{L}'’-])`, "gu");

/**
 * Words are given to somebody who did not write them. Each person named as saying something needs their own message
 * among the sources; what somebody wants may also come from their own wish.
 */
export function putInMouth(text: string, refs: ReadonlySet<string>, context: CheckInput): boolean {
  return [...text.matchAll(GIVEN)].some((m) => {
    const wanted = m[3] === "wants" || m[3] === "would like";
    return [m[1], m[2]].some((slot) => slot !== undefined && ![...refs].some((ref) =>
      (ref.startsWith("c_") || (wanted && ref.startsWith("w_"))) && `{{${saidBy(ref, context)}}}` === slot));
  });
}

/** True when a sentence reports what a member wrote, wants, agreed or promised. */
export function reportsMember(text: string, cited: readonly Fact[]): boolean {
  let rest = cited.length > 0 && cited.every((f) => f.source === "ASKER")
    ? text.replace(/\byou wrote\b/gi, "")
    : text;
  if (cited.length > 0) {
    rest = rest
      .replace(/\bthe (?:record|rule(?: in force)?|rules) says?\b/gi, "")
      .replace(/\byou asked about\b/gi, "")
      .replace(/\bas the chat says\b/gi, "");
  }
  return REPORT_VERB.test(rest);
}
