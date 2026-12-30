/**
 * What can be told, and the words for it. A lock screen is read by anyone near it: no amount, no message text, no code
 * and nothing of a private payment. A caller gives an event and whom it concerns, never a sentence.
 */
export type Category = "money" | "votes" | "goals" | "messages" | "security";
export const CHOOSABLE = ["money", "votes", "goals", "messages"] as const;
export type Preferences = Record<(typeof CHOOSABLE)[number], boolean>;
export const DEFAULT_PREFERENCES: Preferences = { money: true, votes: true, goals: true, messages: false };

export interface Names { readonly who: string | null; readonly place: string | null }
export interface Words { readonly title: string; readonly body: string; readonly path: string }

const OPEN = "Open Sync to see it.";
const NOT_YOU = "Not you? Open Sync.";

interface EventDef { readonly category: Category; readonly words: (names: Names, groupId: string | null) => Words }

const group = (id: string | null) => (id ? `#/g/${id}` : "#/");

export const EVENTS = {
  money_received: { category: "money", words: ({ who }) => ({ title: who ? `${who} paid you` : "Money arrived", body: OPEN, path: "#/wallet" }) },
  payment_asked: { category: "money", words: ({ who }) => ({ title: `${who ?? "Someone"} asks you to pay`, body: OPEN, path: "#/wallet" }) },
  withdrawal_ready: { category: "money", words: ({ place }, id) => ({ title: "Your withdrawal is ready", body: place ?? OPEN, path: group(id) }) },
  bill_waiting: { category: "money", words: ({ place }) => ({ title: "A bill is waiting for you", body: place ?? OPEN, path: "#/wallet" }) },
  approval_needed: { category: "votes", words: ({ place }, id) => ({ title: "Your vote is needed", body: place ?? OPEN, path: group(id) }) },
  rules_ending: { category: "votes", words: ({ place }, id) => ({ title: "Rules are ending soon", body: place ?? OPEN, path: group(id) }) },
  goal_waiting: { category: "goals", words: ({ place }, id) => ({ title: "A goal is waiting for you", body: place ?? OPEN, path: group(id) }) },
  goal_reached: { category: "goals", words: ({ place }, id) => ({ title: "Goal reached", body: place ?? OPEN, path: group(id) }) },
  goal_missed: { category: "goals", words: ({ place }, id) => ({ title: "Goal missed", body: place ?? OPEN, path: group(id) }) },
  message: { category: "messages", words: ({ who }, id) => ({ title: who ? `New message from ${who}` : "New message", body: OPEN, path: id ? group(id) : "#/people" }) },
  private: { category: "money", words: () => ({ title: "Sync", body: "Open Sync.", path: "#/" }) },
  new_sign_in: { category: "security", words: () => ({ title: "New sign-in to your account", body: NOT_YOU, path: "#/security" }) },
  passkey_added: { category: "security", words: () => ({ title: "A passkey was added", body: NOT_YOU, path: "#/account" }) },
  passkey_removed: { category: "security", words: () => ({ title: "A passkey was removed", body: NOT_YOU, path: "#/account" }) },
  test: { category: "security", words: () => ({ title: "Alerts are on", body: "This is a test from Sync.", path: "#/" }) },
} as const satisfies Record<string, EventDef>;

export type AlertEvent = keyof typeof EVENTS;
export const isEvent = (event: string): event is AlertEvent => Object.hasOwn(EVENTS, event);

/** A figure with a currency, or a long run of digits such as a code. */
const AMOUNT = /[$€£₹¥]|\d{5,}|\d[\d.,\s]*(xlm|usdc|eurc|usd|eur|inr)\b|\b(xlm|usdc|eurc|usd|eur|inr)\s*\d/i;

/** A name people chose, fit for a lock screen; null where it could show an amount or a code. */
export function safeName(name: string | null | undefined): string | null {
  // Control and direction marks could make the words read as something else.
  const clean = (name ?? "").replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ").replace(/\s+/g, " ").trim();
  if (!clean || AMOUNT.test(clean)) return null;
  const letters = [...clean];
  return letters.length > 40 ? `${letters.slice(0, 39).join("")}…` : clean;
}
