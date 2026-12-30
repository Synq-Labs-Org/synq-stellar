/**
 * What a person reads before they say yes. A change of meaning needs a new number, and a new yes. No company is named,
 * so the lines must hold for whichever service is used: one that keeps words longer than they say needs new lines first.
 */
const EARLIER_LINES: Readonly<Record<number, readonly string[]>> = {
  1: Object.freeze([
    "Sync's AI reads what you write in this group to answer questions from its members.",
    "Only your words, from now on.",
    "Names written in a message go with it.",
    "The words are sent to Anthropic, which makes Claude, and may be kept there for up to 30 days.",
    "Sync gives no advice and cannot move money. You can take your yes back at any time.",
  ]),
  2: Object.freeze([
    "Sync's AI reads what you write in this group to answer questions from its members.",
    "Only your words, from now on.",
    "Also what you asked Sync to remember for you.",
    "Names written in a message go with it.",
    "The words are sent to Anthropic, which makes Claude, and may be kept there for up to 30 days, longer if its safety check flags them.",
    "Sync gives no advice and cannot move money. You can take your yes back at any time.",
  ]),
};

export const NOTICE = Object.freeze({
  version: 3,
  lines: Object.freeze([
    "Sync's AI reads what you write in this group to answer questions from its members.",
    "Only your words, from now on.",
    "Also what you asked Sync to remember for you.",
    "Names written in a message go with it.",
    "The words are sent to an outside AI service, which may be changed for another one. It may keep them for up to 30 days, longer if its safety check flags them.",
    "Sync gives no advice and cannot move money. You can take your yes back at any time.",
  ]),
});
export const notice = () => ({ version: NOTICE.version, lines: [...NOTICE.lines] });

/** What a person reads before turning their own switch on. */
export const OWN_NOTICE = Object.freeze({
  version: 2,
  lines: Object.freeze([
    "You can ask Sync questions that only you see.",
    "It also reads what you asked Sync to remember for you.",
    "In groups where you said yes, it reads what you write under that yes; if you turned this off before, only from now on. This gives no group a yes.",
    "What you ask, and what is needed to answer, is sent to an outside AI service, which may be changed for another one. It may keep it for up to 30 days, longer if its safety check flags it.",
    "Sync gives no advice and cannot move money. You can turn this off at any time.",
  ]),
});
export const ownNotice = () => ({ version: OWN_NOTICE.version, lines: [...OWN_NOTICE.lines] });

/** Lines in today's notice that were not in the notice this person agreed to. */
export function newLinesSince(earlierVersion: number | null): string[] {
  if (earlierVersion === null || earlierVersion >= NOTICE.version) return [];
  const earlier = new Set(EARLIER_LINES[earlierVersion] ?? []);
  return NOTICE.lines.filter((line) => !earlier.has(line));
}
