/**
 * Which of the ready-made answers a question asks for, by a few plain English words. A guess that is wrong only shows a
 * figure nobody asked for, or none.
 */
export type Topic = "GROUP_HOLDS" | "MY_SHARE" | "MY_BALANCE" | "RULES" | "MY_PAYMENT";

const PATTERNS: readonly (readonly [Topic, RegExp])[] = [
  ["MY_SHARE", /\b(my|our) (share|part|cut)\b|\bshare of\b|\bwhat (do|would) i (own|get)\b/i],
  ["GROUP_HOLDS", /\b(we|our|group'?s?) (hold|holds|have|has|balance|money|funds?|cash)\b|\b(do we|does the group) (hold|have)\b/i],
  ["MY_BALANCE", /\bmy (balance|money|wallets?|account)\b|\b(do i|have i) (have|got|hold)\b|(?<!\b(?:our|group'?s?) )\bbalance\b/i],
  ["RULES", /\brules?\b|\ballowed\b|\blimits?\b|\bcan (the agent|we|sync)\b/i],
  ["MY_PAYMENT", /\b(payment|transfer|deposit)\b|\b(did|has) (it|that|my money) (go|gone|arrive|arrived)\b|\bwent through\b|\bgo through\b/i],
];

export const topicsOf = (text: string): Topic[] => PATTERNS.flatMap(([topic, pattern]) => (pattern.test(text) ? [topic] : []));
